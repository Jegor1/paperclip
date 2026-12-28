import { and, desc, eq, gt, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { hasWorkspaceRestoreFailure, type ExecutionReconciliation } from "@paperclipai/shared";
import {
  LEGACY_RECOVERY_CAUSE,
  legacyExecutionNeedsReconciliation,
  legacyExecutionNeedsReconciliationWithEvidence,
  legacyReconciliationRunFields,
  terminalizeLegacyExecution,
} from "./legacy-execution-recovery.js";
import { markExecutionReconciliation, validateExecutionReconciliation } from "./execution-recovery-resolution.js";
import { hasUnrestoredRemoteWorkspace } from "./legacy-workspace-restore-recovery.js";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";
import { persistActivity } from "./activity-log.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { HttpError } from "../errors.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";

/** AGE-8770: an interrupted legacy run is reconciled by the assigned agent, not the board. */
export const AUTOMATIC_LEGACY_RECONCILIATION_POLICY = "agent_verify_v1";
export const MAX_AUTOMATIC_LEGACY_RECONCILIATIONS = 2;
export const AUTOMATIC_RECONCILIATION_ACTOR = "execution-recovery";
/** Only a restart can prove the provider died without an outcome; other failures keep the board hold. */
export const RESTART_INTERRUPTION_CODES = ["orphaned_running_run", "server_shutdown_interrupted"];

class NotApplicable extends Error {}

export type LegacyHoldAgentReconciliationOutcome =
  /** This call turned the hold into an agent continuation (wake delivered by the continuation worker). */
  | "reconciled"
  /** An earlier pass already reconciled this run; the continuation is delivered or in flight. */
  | "already_reconciled"
  /** Not handled here: the caller keeps the existing hold/escalation behaviour. */
  | "not_applicable";

type Run = typeof heartbeatRuns.$inferSelect;
type Action = typeof issueRecoveryActions.$inferSelect;

export function automaticReconciliationInstruction(runId: string) {
  return (
    `Run ${runId} was interrupted by a server restart. Before redoing anything, verify what is already done ` +
    "(comments, commits, files, pull requests) and do not repeat external actions that were already performed. " +
    "Then continue the task. This is a new turn, not a replay of the old run."
  );
}

async function latestHold(db: Db, companyId: string, issueId: string, runId: string): Promise<Action | null> {
  const [row] = await db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, companyId),
    eq(issueRecoveryActions.sourceIssueId, issueId),
    eq(issueRecoveryActions.cause, LEGACY_RECOVERY_CAUSE),
    eq(issueRecoveryActions.fingerprint, `legacy-execution:${runId}`),
  )).orderBy(desc(issueRecoveryActions.createdAt)).limit(1);
  return row ?? null;
}

/** Automatic reconciliations of this issue since its last succeeded run, plus one. */
async function automaticAttempt(db: Db, source: Run, issueId: string): Promise<number> {
  const [lastSuccess] = await db.select({ finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, source.companyId), eq(heartbeatRuns.agentId, source.agentId),
    eq(heartbeatRuns.status, "succeeded"), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
  )).orderBy(desc(heartbeatRuns.finishedAt)).limit(1);
  const done = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, source.companyId),
    eq(issueRecoveryActions.sourceIssueId, issueId),
    eq(issueRecoveryActions.cause, LEGACY_RECOVERY_CAUSE),
    eq(issueRecoveryActions.returnOwnerAgentId, source.agentId),
    sql`${issueRecoveryActions.evidence}->'automaticReconciliation'->>'policy' = ${AUTOMATIC_LEGACY_RECONCILIATION_POLICY}`,
    ...(lastSuccess?.finishedAt ? [gt(issueRecoveryActions.createdAt, lastSuccess.finishedAt)] : []),
  ));
  return done.length + 1;
}

/**
 * Resolve the legacy-execution hold of an interrupted run by handing it to the
 * assigned agent. The hold stays as the durable record: it gets an
 * `executionReconciliation` decision (so later passes see it as settled) and the
 * existing continuation worker delivers exactly one fresh turn with
 * `previousRunId`. Callers must already have checked invokability, active
 * execution paths, pending interactions, pauses, budget and operator stops.
 */
export async function reconcileLegacyHoldWithAgent(
  db: Db,
  input: { companyId: string; issueId: string; agentId: string; sourceRunId: string;
    /** Called after commit with the reconciled action id, to deliver its single wake at once. */
    deliver?: (actionId: string) => Promise<unknown> },
): Promise<LegacyHoldAgentReconciliationOutcome> {
  const { companyId, issueId, agentId } = input;
  const [source] = await db.select(legacyReconciliationRunFields).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, input.sourceRunId),
  ));
  if (!source || source.agentId !== agentId || source.runtimeMode !== "legacy" ||
      source.status !== "interrupted" || !RESTART_INTERRUPTION_CODES.includes(String(source.errorCode))) return "not_applicable";
  // File repair and unrestored sandboxes need the board; a fresh turn cannot prove them.
  if (hasWorkspaceRestoreFailure(source.resultJson) || hasRequiredWorkspaceRecovery(source.resultJson) ||
      !legacyExecutionNeedsReconciliation(source) || await hasUnrestoredRemoteWorkspace(db, source) ||
      !(await legacyExecutionNeedsReconciliationWithEvidence(db, source))) return "not_applicable";
  const leases = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, companyId), eq(environmentLeases.heartbeatRunId, source.id)));
  if (leases.some(lease => lease.provider !== "local" && !hasRemoteTerminationReceipt(lease))) return "not_applicable";

  const early = await latestHold(db, companyId, issueId, source.id);
  if (early?.evidence.executionReconciliation) {
    return early.evidence.automaticReconciliation ? "already_reconciled" : "not_applicable";
  }
  const attempt = await automaticAttempt(db, source, issueId);
  if (attempt > MAX_AUTOMATIC_LEGACY_RECONCILIATIONS) return "not_applicable";

  const decision: ExecutionReconciliation = {
    runId: source.id,
    providerStopped: true,
    actionOutcome: "mixed",
    outcomeEvidence:
      `Automatic reconciliation by the assigned agent. Run ${source.id} ended as ${source.status}` +
      `${source.errorCode ? ` (${source.errorCode})` : ""}; its action outcomes are unverified. ` +
      "The agent must check recorded work before acting and must not repeat completed external actions.",
  };
  const now = new Date();
  const note = automaticReconciliationInstruction(source.id);
  try {
    // One transaction from the issue lock to the decision: no other resolver
    // (settleUnrecoverableExecutions, a board action) can interleave. If any
    // check fails the hold created here is rolled back and the caller keeps
    // the board-owned behaviour.
    const reconciled = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await tx.execute(sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`);
      const [task] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for("update");
      if (!task || task.assigneeAgentId !== agentId || !["todo", "in_progress"].includes(task.status) ||
          task.executionRunId || task.checkoutRunId) throw new NotApplicable();
      const [latest] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId),
        sql`coalesce(${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.issueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId') = ${issueId}`,
      )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
      if (latest?.id !== source.id) throw new NotApplicable();

      let hold = await latestHold(txDb, companyId, issueId, source.id);
      if (!hold) {
        const terminalized = await terminalizeLegacyExecution({ db: txDb, run: source, status: source.status, fromStatuses: [source.status] });
        if (!terminalized) throw new NotApplicable();
        hold = await latestHold(txDb, companyId, issueId, source.id);
      }
      if (hold) hold = (await tx.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.id)).for("update"))[0] ?? null;
      const settledByPolicy = (hold?.evidence.automaticRecovery as { replay?: unknown } | undefined)?.replay === "blocked";
      const budget = hold?.evidence.recoveryBudget as { state?: unknown } | undefined;
      if (!hold || hold.evidence.executionReconciliation || !hold.returnOwnerAgentId || hold.returnOwnerAgentId !== agentId ||
          hold.evidence.runId !== source.id || budget?.state === "exhausted" ||
          !(["active", "escalated"].includes(hold.status) || (hold.status === "resolved" && settledByPolicy))) throw new NotApplicable();

      try {
        await validateExecutionReconciliation({ db: txDb, companyId, issueId, agentId, sourceRunId: source.id, decision });
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) throw new NotApplicable();
        throw error;
      }
      await markExecutionReconciliation(txDb, hold, decision, AUTOMATIC_RECONCILIATION_ACTOR);
      await tx.update(issueRecoveryActions).set({
        status: "resolved",
        outcome: "restored",
        resolvedAt: now,
        updatedAt: now,
        nextAction: note,
        resolutionNote: note,
        wakePolicy: null,
        monitorPolicy: null,
        evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
          failureSummary: `Run ${source.id} was interrupted by a restart (${source.errorCode ?? source.status}).`,
          automaticReconciliation: {
            policy: AUTOMATIC_LEGACY_RECONCILIATION_POLICY, runId: source.id, agentId, attempt,
            maxAttempts: MAX_AUTOMATIC_LEGACY_RECONCILIATIONS, recordedAt: now.toISOString(),
          },
        })}::jsonb`,
      }).where(eq(issueRecoveryActions.id, hold.id));
      await persistActivity(txDb, {
        companyId, actorType: "system", actorId: AUTOMATIC_RECONCILIATION_ACTOR,
        action: "issue.execution_reconciliation_delegated", entityType: "issue", entityId: issueId,
        agentId, runId: source.id,
        details: { recoveryActionId: hold.id, attempt, maxAttempts: MAX_AUTOMATIC_LEGACY_RECONCILIATIONS, policy: AUTOMATIC_LEGACY_RECONCILIATION_POLICY },
      });
      // An older no-replay hold on the same issue still blocks execution: this
      // takeover would not start anything. Roll everything back and stay held.
      if (await getExecutionBlocker(txDb, companyId, issueId)) throw new NotApplicable();
      return hold.id;
    });
    if (input.deliver) await input.deliver(reconciled).catch(() => undefined);
    return "reconciled";
  } catch (error) {
    if (error instanceof NotApplicable || (error instanceof HttpError && error.status === 409)) return "not_applicable";
    throw error;
  }
}
