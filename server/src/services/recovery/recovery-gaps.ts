import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns, issueComments, issueRecoveryActions, issues } from "@paperclipai/db";
import { isAgentAwaitingSetup } from "../../modules/agent-lifecycle/index.js";
import { logActivity } from "../activity-log.js";
import { logger as defaultLogger } from "../../middleware/logger.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { executionBlockerPredicate } from "../execution-blocker.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { issueService } from "../issues.js";
import { issueTreeControlService } from "../issue-tree-control.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "../workspace-restore-recovery-state.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";
import { classifyEscalation } from "./escalation-recovery.js";
import { hasLiveOrQueuedWork, hasOpenBlockers, hasPendingInteraction } from "./recovery-guards.js";
import { providerNeverStarted } from "./recovery-proof.js";

export { providerNeverStarted } from "./recovery-proof.js";

const MIN = 60_000;
const LEGACY_CAUSE = "legacy_execution_requires_reconciliation";
const RETRY_BUDGET_PHRASE = "the bounded retry budget is spent";
/** A board escalation nobody classified is passed on after this wait. */
const UNCLASSIFIED_WAIT_MS = 30 * MIN;
/** Time the stranded reconciler has to write its own action before a blocked task counts as a gap. */
const BLOCKED_GRACE_MS = 5 * MIN;
/** Block comments that are a deliberate gate for the board (budget, setup), never passed on. */
const BOARD_GATE_PREFIX = "Paperclip cannot safely continue automatic recovery because";
const CLOSING_COMMENT_PREFIX = "Paperclip stopped restarting this task by itself";

const HOLD_WAKE_REASON = "recovery_gap_escalated";
const OWNER_WAKE_REASON = "recovery_gap_owner";

type Wakeup = (agentId: string, opts?: Record<string, unknown>) => Promise<unknown>;
type Log = { info: (obj: Record<string, unknown>, msg: string) => void; warn: (obj: Record<string, unknown>, msg: string) => void };
type Action = typeof issueRecoveryActions.$inferSelect;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function readRecoveryGapsConfig(env: Record<string, string | undefined> = process.env) {
  const positive = (raw: string | undefined, fallback: number) => {
    const value = Number.parseInt(raw ?? "", 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    limit: positive(env.PAPERCLIP_RECOVERY_GAPS_MAX_PER_PASS, 5),
    checkLimit: positive(env.PAPERCLIP_RECOVERY_GAPS_MAX_CHECKED, 200),
    dryRun: ["1", "true", "yes"].includes((env.PAPERCLIP_RECOVERY_GAPS_DRY_RUN ?? "").toLowerCase()),
  };
}

/**
 * Every action that keeps this task from running, resolved ones with a no-replay hold included.
 * `GET /issues/:id/recovery-actions` lists these, so what `getExecutionBlocker` reports can always be seen and resolved (AGE-5208).
 */
export async function listExecutionHolds(db: Db, companyId: string, issueId: string) {
  return db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
    or(
      and(
        sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
      ),
      executionBlockerPredicate(),
    ),
  )).orderBy(desc(issueRecoveryActions.createdAt));
}

/**
 * AGE-6911: the paths of internal recovery that left AGE-5208, AGE-6763 and AGE-4086 standing.
 * An outcome that is uncertain is never replayed: it goes, once, to the first invokable manager of the assignee.
 * Only an explicit proof that the provider never started (see `providerNeverStarted`) lifts a no-replay hold.
 * Same limits as the other reconcilers: per-pass cap, cursor per lane, dry run.
 */
export function recoveryGapsService(db: Db, deps: { enqueueWakeup: Wakeup; logger?: Log }) {
  const recoveryActions = issueRecoveryActionService(db);
  const issuesSvc = issueService(db);
  const treeControl = issueTreeControlService(db);
  const log: Log = deps.logger ?? defaultLogger;
  const cursors: Record<"holds" | "blocked" | "boards", string | null> = { holds: null, blocked: null, boards: null };

  async function managerOf(companyId: string, agentId: string | null) {
    if (!agentId) return null;
    const company = await db.select().from(agents).where(eq(agents.companyId, companyId));
    const byId = new Map(company.map((agent) => [agent.id, agent]));
    const seen = new Set<string>([agentId]);
    let current = byId.get(agentId);
    while (current?.reportsTo && !seen.has(current.reportsTo)) {
      seen.add(current.reportsTo);
      const manager = byId.get(current.reportsTo);
      if (!manager) return null;
      if (!isAgentAwaitingSetup(manager) && (await evaluateAgentInvokabilityFromDb(db, manager)).invokable) return manager;
      current = manager;
    }
    return null;
  }

  async function lastSystemComment(issueId: string) {
    const [row] = await db.select({ id: issueComments.id, body: issueComments.body, createdAt: issueComments.createdAt }).from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), isNull(issueComments.authorAgentId), isNull(issueComments.authorUserId),
        isNull(issueComments.deletedAt), sql`${issueComments.body} not like ${CLOSING_COMMENT_PREFIX + "%"}`))
      .orderBy(desc(issueComments.createdAt)).limit(1);
    return row ?? null;
  }

  async function personCommentedSince(issueId: string, since: Date) {
    const [row] = await db.select({ id: issueComments.id }).from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), isNotNull(issueComments.authorUserId), isNull(issueComments.deletedAt),
        gt(issueComments.createdAt, since))).limit(1);
    return Boolean(row);
  }

  async function runById(companyId: string, runId: string | null) {
    if (!runId) return null;
    const [run] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId))).limit(1);
    return run ?? null;
  }

  async function latestRunOf(companyId: string, issueId: string) {
    const [run] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`)).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    return run ?? null;
  }

  async function wake(agentId: string, reason: string, key: string, issueId: string, extra: Record<string, unknown>, source: string) {
    try {
      return await deps.enqueueWakeup(agentId, {
        source: "automation", triggerDetail: "system", reason, payload: { issueId, ...extra }, idempotencyKey: key,
        requestedByActorType: "system", requestedByActorId: null,
        contextSnapshot: { issueId, taskId: issueId, wakeReason: reason, source, ...extra },
      });
    } catch (error) {
      log.warn({ err: error, issueId, agentId }, "recovery gaps: the wake failed");
      return null;
    }
  }

  async function note(issueId: string, body: string) {
    await issuesSvc.addComment(issueId, body, {}, { authorType: "system" });
  }

  async function activity(action: Action, identifier: string | null, source: string, details: Record<string, unknown>) {
    await logActivity(db, {
      companyId: action.companyId, actorType: "system", actorId: "recovery", agentId: null, runId: null,
      action: "issue.recovery_action_resolved", entityType: "issue", entityId: action.sourceIssueId,
      details: { identifier, source, recoveryActionId: action.id, ...details },
    });
  }

  function page(rows: Array<{ id: string }>, checkLimit: number, lane: keyof typeof cursors, lastId: string | null, stoppedEarly: boolean) {
    cursors[lane] = stoppedEarly ? lastId : rows.length >= checkLimit ? rows[rows.length - 1]!.id : null;
  }

  async function reconcile(opts: { now?: Date; limit?: number; checkLimit?: number; dryRun?: boolean; env?: Record<string, string | undefined> } = {}) {
    const config = readRecoveryGapsConfig(opts.env ?? process.env);
    const now = opts.now ?? new Date();
    const limit = opts.limit ?? config.limit;
    const checkLimit = opts.checkLimit ?? config.checkLimit;
    const dryRun = opts.dryRun ?? config.dryRun;
    const result = { checked: 0, released: 0, escalated: 0, owned: 0, reowned: 0, closed: 0, skipped: 0, issueIds: [] as string[] };
    const spent = () => result.released + result.escalated + result.owned + result.reowned >= limit;

    // Lane 1 (AGE-5208): the hold that blocks the task but nobody lists.
    {
      const rows = await db.select({ action: issueRecoveryActions, issue: issues }).from(issueRecoveryActions)
        .innerJoin(issues, and(eq(issues.id, issueRecoveryActions.sourceIssueId), eq(issues.companyId, issueRecoveryActions.companyId)))
        .where(and(
          eq(issueRecoveryActions.cause, LEGACY_CAUSE), inArray(issueRecoveryActions.status, ["resolved", "cancelled"]),
          sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
          sql`${issueRecoveryActions.evidence}->'gapEscalation' is null`, sql`${issueRecoveryActions.evidence}->'gapRelease' is null`,
          sql`${issueRecoveryActions.evidence}->>'workspaceRestoreFailure' is distinct from 'restore_unsafe_archive'`,
          sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery' is null`,
          sql`${issues.status} not in ('done', 'cancelled')`, isNull(issues.hiddenAt),
          cursors.holds ? gt(issueRecoveryActions.id, cursors.holds) : undefined,
        )).orderBy(asc(issueRecoveryActions.id)).limit(checkLimit);
      let lastId: string | null = null;
      let stoppedEarly = false;
      for (const { action, issue } of rows) {
        if (!dryRun && spent()) { stoppedEarly = true; break; }
        lastId = action.id;
        result.checked += 1;
        try {
          const evidence = record(action.evidence);
          const runId = [evidence.runId, evidence.sourceRunId].find((value): value is string => typeof value === "string") ?? null;
          const run = await runById(action.companyId, runId);
          if (providerNeverStarted(run)) {
            result.released += 1;
            result.issueIds.push(issue.id);
            if (dryRun) continue;
            const released = await db.update(issueRecoveryActions).set({
              status: "resolved", outcome: "false_positive", resolvedAt: now, updatedAt: now,
              resolutionNote: "The run recorded that the provider never started, so nothing happened that could be replayed.",
              evidence: sql`jsonb_set(${issueRecoveryActions.evidence}, '{automaticRecovery,replay}', '"allowed"'::jsonb, false) ||
                ${JSON.stringify({ gapRelease: { at: now.toISOString(), runId, proof: "provider_work_not_started" } })}::jsonb`,
            }).where(and(eq(issueRecoveryActions.id, action.id), sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`))
              .returning({ id: issueRecoveryActions.id });
            if (released.length) await activity(action, issue.identifier, "recovery.gap_release", { reason: "provider_work_not_started", runId });
            else result.released -= 1;
            continue;
          }
          result.escalated += 1;
          result.issueIds.push(issue.id);
          if (dryRun) continue;
          const manager = await managerOf(action.companyId, issue.assigneeAgentId);
          // The mark first: a failing comment or wake must not make the next pass write it again.
          const marked = await db.update(issueRecoveryActions).set({
            evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({ gapEscalation: { to: manager?.id ?? null, at: now.toISOString(), reason: "uncertain_hold", runId } })}::jsonb`,
            updatedAt: now,
          }).where(and(eq(issueRecoveryActions.id, action.id), sql`${issueRecoveryActions.evidence}->'gapEscalation' is null`))
            .returning({ id: issueRecoveryActions.id });
          if (!marked.length) { result.escalated -= 1; continue; }
          await note(issue.id, manager
            ? `Paperclip found a hold on this task that was not listed: the earlier run may have acted before it stopped, so nothing is replayed. ${manager.name} has been asked to look at it; it clears only when the outcome is verified.`
            : "Paperclip found a hold on this task that was not listed: the earlier run may have acted before it stopped, so nothing is replayed. No manager of the assignee can take it; it is listed for the board.");
          if (manager) {
            await wake(manager.id, HOLD_WAKE_REASON, `recovery_gap:${action.id}`, issue.id, { recoveryActionId: action.id }, "recovery.gap_escalated");
          }
        } catch (error) {
          result.skipped += 1;
          log.warn({ err: error, issueId: issue.id }, "recovery gaps: could not check this hold, going on with the others");
        }
      }
      page(rows.map((row) => ({ id: row.action.id })), checkLimit, "holds", lastId, stoppedEarly);
    }

    // Lane 2 (AGE-6763): blocked by the retry budget with no recovery action at all.
    {
      const rows = await db.select().from(issues).where(and(
        eq(issues.status, "blocked"), isNotNull(issues.assigneeAgentId), isNull(issues.assigneeUserId), isNull(issues.hiddenAt),
        sql`not exists (select 1 from issue_recovery_actions a where a.company_id = ${issues.companyId}
          and a.source_issue_id = ${issues.id} and a.status in ('active', 'escalated'))`,
        cursors.blocked ? gt(issues.id, cursors.blocked) : undefined,
      )).orderBy(asc(issues.id)).limit(checkLimit);
      let lastId: string | null = null;
      let stoppedEarly = false;
      for (const issue of rows) {
        if (!dryRun && spent()) { stoppedEarly = true; break; }
        lastId = issue.id;
        result.checked += 1;
        try {
          const comment = await lastSystemComment(issue.id);
          if (!comment || !comment.body.includes(RETRY_BUDGET_PHRASE) || now.getTime() - comment.createdAt.getTime() < BLOCKED_GRACE_MS) continue;
          if (await personCommentedSince(issue.id, comment.createdAt)
            || await hasOpenBlockers(db, issue.companyId, issue.id)
            || await hasPendingInteraction(db, issue.companyId, issue.id)
            || await hasLiveOrQueuedWork(db, issue.companyId, issue.id)
            || await isAutomaticRecoverySuppressedByPauseHold(db, issue.companyId, issue.id, treeControl)) continue;
          const fingerprint = `retry_budget_spent:${issue.id}:${comment.id}`;
          const [known] = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
            eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.sourceIssueId, issue.id), eq(issueRecoveryActions.fingerprint, fingerprint))).limit(1);
          if (known) continue;
          result.owned += 1;
          result.issueIds.push(issue.id);
          if (dryRun) continue;
          const run = await latestRunOf(issue.companyId, issue.id);
          const manager = await managerOf(issue.companyId, issue.assigneeAgentId);
          const outcomeUncertain = !providerNeverStarted(run);
          const action = await recoveryActions.upsertSourceScoped({
            companyId: issue.companyId, sourceIssueId: issue.id, kind: "stranded_assigned_issue",
            ownerType: manager ? "agent" : "board", ownerAgentId: manager?.id ?? null, ownerUserId: null,
            previousOwnerAgentId: issue.assigneeAgentId, returnOwnerAgentId: issue.assigneeAgentId,
            cause: "retry_budget_spent_without_action", fingerprint,
            evidence: {
              previousStatus: "in_progress", latestRunId: run?.id ?? null, latestRunStatus: run?.status ?? null, blockCommentId: comment.id,
              outcomeUncertain, gapSource: "blocked_without_action",
              gapEscalation: { to: manager?.id ?? null, at: now.toISOString(), reason: "retry_budget_spent" },
            },
            nextAction: outcomeUncertain
              ? "Inspect the last run: its outcome is uncertain, so do not replay it. Then retry the original assignee, reassign, or resolve the task."
              : "The last run never reached the provider. Retry the original assignee, reassign, or resolve the task.",
            wakePolicy: manager
              ? { type: "gap_owner", reason: "retry_budget_spent", preservesSourceAssignee: true }
              : { type: "board_escalation", reason: "retry_budget_spent", preservesSourceAssignee: true },
            maxAttempts: null, lastAttemptAt: now,
          });
          await note(issue.id, manager
            ? `Paperclip found this task blocked after its retry budget with nobody assigned to decide. ${manager.name} has it now; the last run's outcome is ${outcomeUncertain ? "uncertain, so nothing is replayed" : "known (the provider never started)"}.`
            : "Paperclip found this task blocked after its retry budget with nobody assigned to decide. No manager of the assignee can take it, so it is listed for the board.");
          if (manager) {
            await wake(manager.id, OWNER_WAKE_REASON, `${OWNER_WAKE_REASON}:${issue.id}:${comment.id}`, issue.id, { recoveryActionId: action.id }, "recovery.gap_owner");
          }
        } catch (error) {
          result.skipped += 1;
          log.warn({ err: error, issueId: issue.id }, "recovery gaps: could not check this task, going on with the others");
        }
      }
      page(rows, checkLimit, "blocked", lastId, stoppedEarly);
    }

    // Lane 3 (AGE-4086): a board action whose block comment no restart kind recognises.
    {
      const rows = await db.select({ action: issueRecoveryActions, issue: issues }).from(issueRecoveryActions)
        .innerJoin(issues, and(eq(issues.id, issueRecoveryActions.sourceIssueId), eq(issues.companyId, issueRecoveryActions.companyId)))
        .where(and(
          inArray(issueRecoveryActions.status, ["active", "escalated"]), eq(issueRecoveryActions.ownerType, "board"),
          inArray(issueRecoveryActions.cause, ["stranded_assigned_issue", "deliberate_wait_without_target"]),
          sql`${issueRecoveryActions.evidence}->'gapEscalation' is null`,
          eq(issues.status, "blocked"), isNotNull(issues.assigneeAgentId), isNull(issues.assigneeUserId), isNull(issues.hiddenAt),
          cursors.boards ? gt(issueRecoveryActions.id, cursors.boards) : undefined,
        )).orderBy(asc(issueRecoveryActions.id)).limit(checkLimit);
      let lastId: string | null = null;
      let stoppedEarly = false;
      for (const { action, issue } of rows) {
        if (!dryRun && spent()) { stoppedEarly = true; break; }
        lastId = action.id;
        result.checked += 1;
        try {
          const evidence = record(action.evidence);
          const comment = await lastSystemComment(issue.id);
          if (comment?.body.trimStart().startsWith(BOARD_GATE_PREFIX)) continue;
          const since = comment?.createdAt ?? action.createdAt;
          if (now.getTime() - since.getTime() < UNCLASSIFIED_WAIT_MS) continue;
          const runId = typeof evidence.latestRunId === "string" ? evidence.latestRunId : null;
          const kind = classifyEscalation({ cause: action.cause, ownerType: action.ownerType, evidence: action.evidence, lastSystemComment: comment?.body ?? null,
            providerNeverStarted: providerNeverStarted(await runById(action.companyId, runId)) });
          // A kind that escalation recovery restarts (or has exhausted for the operator) is not a gap.
          if (kind || evidence.autoRecoveryExhausted === true) continue;
          if (await personCommentedSince(issue.id, since)) continue;
          if (dryRun) { result.reowned += 1; result.issueIds.push(issue.id); continue; }
          const manager = await managerOf(action.companyId, issue.assigneeAgentId);
          const mark = { gapEscalation: { to: manager?.id ?? null, at: now.toISOString(), reason: "unclassified_board_escalation", runId } };
          const evidenceWithMark = sql`${issueRecoveryActions.evidence} || ${JSON.stringify(mark)}::jsonb`;
          const moved = await db.update(issueRecoveryActions).set(manager ? {
            ownerType: "agent", ownerAgentId: manager.id, ownerUserId: null,
            previousOwnerAgentId: action.previousOwnerAgentId ?? issue.assigneeAgentId,
            returnOwnerAgentId: action.returnOwnerAgentId ?? issue.assigneeAgentId,
            wakePolicy: { type: "gap_owner", reason: action.cause, preservesSourceAssignee: true },
            nextAction: "Inspect the evidence: the outcome of the last run may be uncertain, so do not replay it. Then retry the original assignee, reassign, or resolve the task.",
            evidence: evidenceWithMark, updatedAt: now,
          } : { evidence: evidenceWithMark, updatedAt: now })
            .where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.ownerType, "board"), sql`${issueRecoveryActions.evidence}->'gapEscalation' is null`))
            .returning({ id: issueRecoveryActions.id });
          if (!moved.length) continue;
          if (manager) result.reowned += 1; else result.escalated += 1;
          result.issueIds.push(issue.id);
          await note(issue.id, manager
            ? `Paperclip does not restart this task by itself: the earlier run may have acted before it stopped. ${manager.name} has been asked to decide the next step.`
            : "Paperclip does not restart this task by itself: the earlier run may have acted before it stopped. No manager of the assignee can take it, so it stays with the board.");
          if (manager) await wake(manager.id, HOLD_WAKE_REASON, `recovery_gap:${action.id}`, issue.id, { recoveryActionId: action.id }, "recovery.gap_escalated");
        } catch (error) {
          result.skipped += 1;
          log.warn({ err: error, issueId: issue.id }, "recovery gaps: could not check this action, going on with the others");
        }
      }
      page(rows.map((row) => ({ id: row.action.id })), checkLimit, "boards", lastId, stoppedEarly);
    }

    // Lane 4: an action passed to a manager whose task is over has nothing left to decide.
    {
      const rows = await db.select({ action: issueRecoveryActions, issue: issues }).from(issueRecoveryActions)
        .innerJoin(issues, and(eq(issues.id, issueRecoveryActions.sourceIssueId), eq(issues.companyId, issueRecoveryActions.companyId)))
        .where(and(inArray(issueRecoveryActions.status, ["active", "escalated"]), eq(issueRecoveryActions.ownerType, "agent"),
          sql`${issueRecoveryActions.wakePolicy}->>'type' = 'gap_owner'`, inArray(issues.status, ["done", "cancelled"]))).limit(checkLimit);
      for (const { action, issue } of rows) {
        result.checked += 1;
        if (dryRun) { result.closed += 1; continue; }
        try {
          const closed = await recoveryActions.resolveActiveForIssue({ companyId: action.companyId, sourceIssueId: action.sourceIssueId,
            actionId: action.id, status: "resolved", outcome: "restored", resolutionNote: "source_terminal" });
          if (closed) result.closed += 1;
        } catch (error) {
          result.skipped += 1;
          log.warn({ err: error, issueId: issue.id }, "recovery gaps: could not close this action");
        }
      }
    }

    if (dryRun) log.info({ ...result, issueIds: undefined }, "recovery gaps dry run: nothing was written or woken");
    return result;
  }
  return { reconcile };
}
