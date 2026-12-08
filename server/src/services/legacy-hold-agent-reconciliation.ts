import { and, desc, eq, sql } from "drizzle-orm";
import { heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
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

/** AGE-8770: an interrupted legacy run is reconciled by the assigned agent, not the board. */
export const AUTOMATIC_LEGACY_RECONCILIATION_POLICY = "agent_verify_v1";
export const MAX_AUTOMATIC_LEGACY_RECONCILIATIONS = 2;
export const AUTOMATIC_RECONCILIATION_ACTOR = "system:agent-reconciliation";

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

/** 1 for a first interruption, n+1 when this run is the successor of an automatic reconciliation n. */
async function automaticAttempt(db: Db, source: Run, issueId: string): Promise<number> {
  const previousRunId = source.retryOfRunId ??
    (typeof source.contextSnapshot?.previousRunId === "string" ? source.contextSnapshot.previousRunId : null);
  if (!previousRunId) return 1;
  const [previous] = await db.select({ evidence: issueRecoveryActions.evidence }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, source.companyId),
    eq(issueRecoveryActions.sourceIssueId, issueId),
    eq(issueRecoveryActions.cause, LEGACY_RECOVERY_CAUSE),
    eq(issueRecoveryActions.fingerprint, `legacy-execution:${previousRunId}`),
    sql`${issueRecoveryActions.evidence}->'automaticReconciliation'->>'policy' = ${AUTOMATIC_LEGACY_RECONCILIATION_POLICY}`,
  )).limit(1);
  const attempt = Number((previous?.evidence.automaticReconciliation as { attempt?: unknown } | undefined)?.attempt);
  return previous ? (Number.isFinite(attempt) ? attempt : 1) + 1 : 1;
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
  input: { companyId: string; issueId: string; agentId: string; sourceRunId: string },
): Promise<LegacyHoldAgentReconciliationOutcome> {
  const { companyId, issueId, agentId } = input;
  const [source] = await db.select(legacyReconciliationRunFields).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, input.sourceRunId),
  ));
  if (!source || source.agentId !== agentId || source.runtimeMode !== "legacy" ||
      !["failed", "timed_out", "interrupted", "cancelled"].includes(source.status)) return "not_applicable";
  // File repair and unrestored sandboxes need the board; a fresh turn cannot prove them.
  if (hasWorkspaceRestoreFailure(source.resultJson) || hasRequiredWorkspaceRecovery(source.resultJson) ||
      !legacyExecutionNeedsReconciliation(source) || await hasUnrestoredRemoteWorkspace(db, source) ||
      !(await legacyExecutionNeedsReconciliationWithEvidence(db, source))) return "not_applicable";

  let hold = await latestHold(db, companyId, issueId, source.id);
  if (hold?.evidence.executionReconciliation) {
    return hold.evidence.automaticReconciliation ? "already_reconciled" : "not_applicable";
  }
  const attempt = await automaticAttempt(db, source, issueId);
  if (attempt > MAX_AUTOMATIC_LEGACY_RECONCILIATIONS) return "not_applicable";

  if (!hold) {
    const terminalized = await terminalizeLegacyExecution({ db, run: source, status: source.status, fromStatuses: [source.status] });
    if (!terminalized) return "not_applicable";
    hold = await latestHold(db, companyId, issueId, source.id);
  }
  const settledByPolicy = (hold?.evidence.automaticRecovery as { replay?: unknown } | undefined)?.replay === "blocked";
  if (!hold || !hold.returnOwnerAgentId || hold.returnOwnerAgentId !== agentId ||
      hold.evidence.runId !== source.id ||
      !(["active", "escalated"].includes(hold.status) || (hold.status === "resolved" && settledByPolicy))) return "not_applicable";

  const decision: ExecutionReconciliation = {
    runId: source.id,
    providerStopped: true,
    actionOutcome: "mixed",
    outcomeEvidence:
      `Automatic reconciliation by the assigned agent. Run ${source.id} ended as ${source.status}` +
      `${source.errorCode ? ` (${source.errorCode})` : ""}; its action outcomes are unverified. ` +
      "The agent must check recorded work before acting and must not repeat completed external actions.",
  };
  try {
    await validateExecutionReconciliation({
      db, companyId, issueId, agentId, sourceRunId: source.id, decision,
    });
  } catch {
    return "not_applicable";
  }

  const now = new Date();
  const note = automaticReconciliationInstruction(source.id);
  return db.transaction(async (tx) => {
    const [task] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for("update");
    const [action] = await tx.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold!.id)).for("update");
    if (!task || !action || action.evidence.executionReconciliation || task.assigneeAgentId !== agentId ||
        ["done", "cancelled"].includes(task.status) ||
        !(["active", "escalated"].includes(action.status) || (action.status === "resolved" &&
          (action.evidence.automaticRecovery as { replay?: unknown } | undefined)?.replay === "blocked"))) return "not_applicable" as const;
    await markExecutionReconciliation(tx as unknown as Db, action, decision, AUTOMATIC_RECONCILIATION_ACTOR);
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
    }).where(eq(issueRecoveryActions.id, action.id));
    await persistActivity(tx as unknown as Db, {
      companyId, actorType: "system", actorId: "execution-recovery",
      action: "issue.execution_reconciliation_delegated", entityType: "issue", entityId: issueId,
      agentId, runId: source.id,
      details: { recoveryActionId: action.id, attempt, maxAttempts: MAX_AUTOMATIC_LEGACY_RECONCILIATIONS, policy: AUTOMATIC_LEGACY_RECONCILIATION_POLICY },
    });
    return "reconciled" as const;
  });
}
