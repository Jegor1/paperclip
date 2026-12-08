import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents, agentWakeupRequests, companies, heartbeatRuns, issueComments, issueRecoveryActions, issueRelations, issueThreadInteractions, issues,
} from "@paperclipai/db";
import { isAgentAwaitingSetup } from "../../modules/agent-lifecycle/index.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { logger as defaultLogger } from "../../middleware/logger.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { issueService } from "../issues.js";
import { issueTreeControlService } from "../issue-tree-control.js";
import { budgetService } from "../budgets.js";
import { getExecutionBlocker } from "../execution-blocker.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";
import { providerNeverStarted } from "./recovery-proof.js";
import { hasLiveOrQueuedWork as hasLiveOrQueuedWorkFor, hasOpenBlockers, hasPendingInteraction as hasPendingInteractionFor } from "./recovery-guards.js";

export type EscalationKind = "assignee_not_invokable" | "retried_dispatch" | "retried_continuation" | "disposition_exhausted"
  | "retried_run" | "stale_after_success";

/** Start of the system comment Paperclip writes when it blocks the task; kept in step with `service.ts` by a test. */
export const ESCALATION_COMMENT_PREFIXES = {
  assignee_not_invokable: "Paperclip cannot safely continue automatic recovery because the original assignee is not invokable",
  retried_dispatch: "Paperclip automatically retried dispatch for this assigned `todo` issue",
  retried_continuation: "Paperclip automatically retried continuation for this assigned `in_progress` issue",
  retried_run: "Paperclip retried this issue's run after it ended without finishing",
} as const;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The kind comes from the action (cause, owner, evidence) and the start of the last system comment. Unknown kinds are left alone.
 * `succeededAfter` (a later run of the assignee finished well) makes the action stale whatever the comment says; `providerNeverStarted`
 * (explicit proof on the action's run) is what lets `retried_run` restart by itself: without it the outcome is uncertain (AGE-6911).
 */
export function classifyEscalation(input: {
  cause: string | null; ownerType: string | null; evidence: unknown; lastSystemComment: string | null;
  providerNeverStarted?: boolean; succeededAfter?: boolean;
}): EscalationKind | null {
  if (input.ownerType !== "board") return null;
  if (input.succeededAfter && (input.cause === "stranded_assigned_issue" || input.cause === "deliberate_wait_without_target")) return "stale_after_success";
  if (input.cause === "deliberate_wait_without_target") {
    const reason = record(input.evidence)?.terminalReason;
    // `unchanged_source_state_exhausted`: the agent waits on purpose, so a restart would only repeat the wait.
    if (typeof reason !== "string" || reason.length === 0 || reason === "unchanged_source_state_exhausted") return null;
    return "disposition_exhausted";
  }
  if (input.cause !== "stranded_assigned_issue") return null;
  const comment = input.lastSystemComment?.trimStart() ?? "";
  for (const kind of ["assignee_not_invokable", "retried_dispatch", "retried_continuation", "retried_run"] as const) {
    if (!comment.startsWith(ESCALATION_COMMENT_PREFIXES[kind])) continue;
    return kind === "retried_run" && !input.providerNeverStarted ? null : kind;
  }
  return null;
}

const MIN = 60_000;
const DELAYS_MS: Record<EscalationKind, number[]> = {
  assignee_not_invokable: [5 * MIN, 30 * MIN, 120 * MIN],
  retried_dispatch: [10 * MIN, 30 * MIN, 120 * MIN],
  retried_continuation: [10 * MIN, 30 * MIN, 120 * MIN],
  disposition_exhausted: [30 * MIN, 120 * MIN],
  retried_run: [10 * MIN, 30 * MIN, 120 * MIN],
  stale_after_success: [0, 10 * MIN, 30 * MIN],
};

/** Wait after the block comment before restart number `attemptsDone + 1`. */
export function escalationRetryDelayMs(kind: EscalationKind, attemptsDone: number) {
  const delays = DELAYS_MS[kind];
  return delays[Math.min(Math.max(attemptsDone, 0), delays.length - 1)]!;
}

/** Restarts allowed per task before it is left to the operator. */
export function escalationRetryLimit(kind: EscalationKind) {
  return DELAYS_MS[kind].length;
}

export function readEscalationRecoveryConfig(env: Record<string, string | undefined> = process.env) {
  const positive = (raw: string | undefined, fallback: number) => {
    const value = Number.parseInt(raw ?? "", 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    limit: positive(env.PAPERCLIP_ESCALATION_RECOVERY_MAX_PER_PASS, 2),
    checkLimit: positive(env.PAPERCLIP_ESCALATION_RECOVERY_MAX_CHECKED, 200),
    maxRunning: positive(env.PAPERCLIP_ESCALATION_RECOVERY_MAX_RUNNING, 20),
    dryRun: ["1", "true", "yes"].includes((env.PAPERCLIP_ESCALATION_RECOVERY_DRY_RUN ?? "").toLowerCase()),
  };
}

type Wakeup = (agentId: string, opts?: Record<string, unknown>) => Promise<unknown>;
type Log = { info: (obj: Record<string, unknown>, msg: string) => void; warn: (obj: Record<string, unknown>, msg: string) => void };

const RECOVERY_WAKE_REASON = "escalation_recovered";
const TWIN_WAKE_REASON = "ai_connection_recovered";
const TWIN_RECENT_MS = 2 * MIN;
const ACTIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];
const REFUSED_WAKE_COOLDOWN_MS = 10 * MIN;
const CLOSING_COMMENT_PREFIX = "Paperclip stopped restarting this task by itself";

/**
 * AGE-5847 part 2: tasks that recovery blocked with a board escalation restart by themselves when the cause is gone
 * (assignee invokable again) or after a growing wait (retried dispatch or continuation, exhausted disposition), a bounded number of times.
 * Same limits as the AI-connection reconciler: per-pass cap, one task per agent, cursor, dry run, wake before the transaction.
 */
type BudgetBlock = (companyId: string, agentId: string | null, context?: { issueId?: string | null; projectId?: string | null }) => Promise<unknown>;

export function escalationRecoveryService(db: Db, deps: { enqueueWakeup: Wakeup; logger?: Log; budgetBlock?: BudgetBlock }) {
  const budgetBlock: BudgetBlock = deps.budgetBlock ?? ((companyId, agentId, context) => budgetService(db).getInvocationBlock(companyId, agentId, context));
  const recoveryActions = issueRecoveryActionService(db);
  const issuesSvc = issueService(db);
  const treeControl = issueTreeControlService(db);
  const log: Log = deps.logger ?? defaultLogger;
  let cursor: string | null = null;
  const refusedUntil = new Map<string, number>();

  async function lastSystemComment(issueId: string) {
    const [row] = await db.select({ id: issueComments.id, body: issueComments.body, createdAt: issueComments.createdAt }).from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), isNull(issueComments.authorAgentId), isNull(issueComments.authorUserId),
        isNull(issueComments.deletedAt), sql`${issueComments.body} not like ${CLOSING_COMMENT_PREFIX + "%"}`))
      .orderBy(desc(issueComments.createdAt)).limit(1);
    return row ?? null;
  }

  /** A person wrote after the block comment: they may be handling the task, so it is left alone. */
  async function personCommentedSince(issueId: string, since: Date) {
    const [row] = await db.select({ id: issueComments.id }).from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), isNotNull(issueComments.authorUserId), isNull(issueComments.deletedAt),
        gt(issueComments.createdAt, since))).limit(1);
    return Boolean(row);
  }

  /** The run named by the action says whether the provider ever started (explicit flags only). */
  async function actionRunNeverStarted(companyId: string, evidence: Record<string, unknown>) {
    const runId = typeof evidence.latestRunId === "string" ? evidence.latestRunId : typeof evidence.runId === "string" ? evidence.runId : null;
    if (!runId) return false;
    const [run] = await db.select({ status: heartbeatRuns.status, resultJson: heartbeatRuns.resultJson, usageJson: heartbeatRuns.usageJson })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId))).limit(1);
    return providerNeverStarted(run ?? null);
  }

  /** A run of the assignee on this task finished well after the block: the action is old news. */
  async function succeededAfter(companyId: string, agentId: string, issueId: string, since: Date) {
    const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "succeeded"),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`, gt(heartbeatRuns.finishedAt, since))).limit(1);
    return Boolean(run);
  }

  async function companyIsActive(companyId: string) {
    const [row] = await db.select({ status: companies.status }).from(companies).where(eq(companies.id, companyId));
    return row?.status === "active";
  }

  async function activeRunCount(companyId: string) {
    const rows = await db.execute(sql`select count(*)::int as n from heartbeat_runs
      where company_id = ${companyId} and status in ('queued', 'running')`) as unknown as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  const openBlockers = (companyId: string, issueId: string) => hasOpenBlockers(db, companyId, issueId);
  const hasLiveOrQueuedWork = (companyId: string, issueId: string) => hasLiveOrQueuedWorkFor(db, companyId, issueId);
  const hasPendingInteraction = (companyId: string, issueId: string) => hasPendingInteractionFor(db, companyId, issueId);

  /** One recovery restart per agent: ours or the AI-connection twin's, still queued or running, or woken by the twin in the last 2 minutes. */
  async function agentHasRecoveryInFlight(companyId: string, agentId: string, now: Date) {
    const reasons = [RECOVERY_WAKE_REASON, TWIN_WAKE_REASON];
    const [wake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
      eq(agentWakeupRequests.status, "queued"), inArray(agentWakeupRequests.reason, reasons))).limit(1);
    if (wake) return true;
    const [recentTwin] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
      eq(agentWakeupRequests.reason, TWIN_WAKE_REASON), gt(agentWakeupRequests.createdAt, new Date(now.getTime() - TWIN_RECENT_MS)))).limit(1);
    if (recentTwin) return true;
    const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES),
      inArray(sql`${heartbeatRuns.contextSnapshot} ->> 'wakeReason'`, reasons))).limit(1);
    return Boolean(run);
  }

  /** Restarts already made for this task (wakes of this reason), read only after the cheap guards. */
  async function attemptsDone(companyId: string, agentId: string, issueId: string) {
    const rows = await db.execute(sql`select count(*)::int as n from agent_wakeup_requests
      where company_id = ${companyId} and agent_id = ${agentId} and reason = ${RECOVERY_WAKE_REASON}
        and payload ->> 'issueId' = ${issueId}`) as unknown as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  async function stillBlockedWithOwner(issue: { id: string; companyId: string; assigneeAgentId: string }, actionId: string) {
    const [current] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues)
      .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)));
    if (!current || current.status !== "blocked" || current.assigneeAgentId !== issue.assigneeAgentId) return false;
    const [action] = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.id, actionId), inArray(issueRecoveryActions.status, ["active", "escalated"])));
    return Boolean(action);
  }

  /** After the wake is queued: one transaction closes the action and moves the task to `todo`. A later cancelled run is the stranded reconciler's. */
  async function settle(issue: { id: string; companyId: string; assigneeAgentId: string }, actionId: string) {
    const publications: ActivityPublication[] = [];
    const settled = await db.transaction(async (tx) => {
      const [locked] = await tx.select({ id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues)
        .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId))).for("update");
      if (!locked || locked.assigneeAgentId !== issue.assigneeAgentId || !["blocked", "todo", "in_progress"].includes(locked.status)) return false;
      const resolved = await recoveryActions.resolveActiveForIssue({ companyId: issue.companyId, sourceIssueId: issue.id, actionId,
        status: "resolved", outcome: "restored", resolutionNote: "The escalation cause is gone or its wait passed; the task went back to its original assignee." }, tx);
      if (!resolved) return false;
      if (locked.status === "blocked") await issuesSvc.update(issue.id, { status: "todo", companyGuard: issue.companyId }, tx, publications);
      return true;
    });
    for (const publication of publications) publishActivity(publication);
    return settled;
  }

  async function reconcile(opts: {
    now?: Date; limit?: number; checkLimit?: number; dryRun?: boolean; env?: Record<string, string | undefined>;
  } = {}) {
    const config = readEscalationRecoveryConfig(opts.env ?? process.env);
    const now = opts.now ?? new Date();
    const limit = opts.limit ?? config.limit;
    const dryRun = opts.dryRun ?? config.dryRun;
    const checkLimit = opts.checkLimit ?? config.checkLimit;
    const maxRunning = config.maxRunning;
    for (const [id, until] of refusedUntil) if (until <= now.getTime()) refusedUntil.delete(id);
    const result = {
      checked: 0, restored: 0, waiting: 0, skipped: 0, exhausted: 0, refusedTracked: 0, issueIds: [] as string[],
      dryRun: undefined as undefined | {
        ready: number; byKind: Partial<Record<EscalationKind, number>>;
        byAgent: Array<{ agentId: string; name: string; adapterType: string; ready: number }>;
      },
    };
    const readyByAgent = new Map<string, { agentId: string; name: string; adapterType: string; ready: number }>();
    const readyByKind: Partial<Record<EscalationKind, number>> = {};

    const rows = await db.select({
      id: issues.id, companyId: issues.companyId, identifier: issues.identifier, assigneeAgentId: issues.assigneeAgentId,
      actionId: issueRecoveryActions.id, cause: issueRecoveryActions.cause, ownerType: issueRecoveryActions.ownerType,
      evidence: issueRecoveryActions.evidence, actionCreatedAt: issueRecoveryActions.createdAt, projectId: issues.projectId,
    }).from(issues)
      .innerJoin(issueRecoveryActions, and(eq(issueRecoveryActions.sourceIssueId, issues.id),
        eq(issueRecoveryActions.companyId, issues.companyId), inArray(issueRecoveryActions.status, ["active", "escalated"]),
        inArray(issueRecoveryActions.cause, ["stranded_assigned_issue", "deliberate_wait_without_target"]),
        eq(issueRecoveryActions.ownerType, "board")))
      .where(and(eq(issues.status, "blocked"), sql`${issues.assigneeAgentId} is not null`, sql`${issues.assigneeUserId} is null`,
        sql`${issues.hiddenAt} is null`, cursor ? gt(issues.id, cursor) : undefined))
      .orderBy(asc(issues.id)).limit(checkLimit);

    const agentCache = new Map<string, typeof agents.$inferSelect | null>();
    const readyCache = new Map<string, boolean>();
    const inFlightCache = new Map<string, boolean>();
    const restartedAgents = new Set<string>();
    const companyCache = new Map<string, boolean>();
    const overloadedCompanies = new Set<string>();
    let lastProcessedId: string | null = null;
    let stoppedEarly = false;

    for (const row of rows) {
      if (!dryRun && result.restored >= limit) { stoppedEarly = true; break; }
      lastProcessedId = row.id;
      result.checked += 1;
      const agentId = row.assigneeAgentId!;
      if ((refusedUntil.get(row.id) ?? 0) > now.getTime()) { result.waiting += 1; continue; }
      try {
        const comment = await lastSystemComment(row.id);
        const evidence = (row.evidence ?? {}) as Record<string, unknown>;
        const since = new Date(Math.max(row.actionCreatedAt.getTime(), comment?.createdAt.getTime() ?? 0));
        const kind = classifyEscalation({ cause: row.cause, ownerType: row.ownerType, evidence: row.evidence, lastSystemComment: comment?.body ?? null,
          providerNeverStarted: await actionRunNeverStarted(row.companyId, evidence),
          succeededAfter: await succeededAfter(row.companyId, agentId, row.id, since) });
        if (!kind) { result.skipped += 1; continue; }
        if (evidence.autoRecoveryExhausted === true && evidence.autoRecoveryExhaustedCommentId === (comment?.id ?? null)) { result.skipped += 1; continue; }
        if (comment && await personCommentedSince(row.id, comment.createdAt)) { result.skipped += 1; continue; }

        if (!agentCache.has(agentId)) agentCache.set(agentId, await db.select().from(agents).where(eq(agents.id, agentId)).then((r) => r[0] ?? null));
        const agent = agentCache.get(agentId);
        if (!agent || agent.companyId !== row.companyId) { result.skipped += 1; continue; }
        if (!readyCache.has(agentId)) {
          readyCache.set(agentId, !isAgentAwaitingSetup(agent) && (await evaluateAgentInvokabilityFromDb(db, agent)).invokable);
        }
        if (!readyCache.get(agentId)) { result.waiting += 1; continue; }

        if (!companyCache.has(row.companyId)) companyCache.set(row.companyId, await companyIsActive(row.companyId));
        if (!companyCache.get(row.companyId)) { result.skipped += 1; continue; }

        if (await openBlockers(row.companyId, row.id)
          || await hasLiveOrQueuedWork(row.companyId, row.id)
          || await hasPendingInteraction(row.companyId, row.id)
          || await isAutomaticRecoverySuppressedByPauseHold(db, row.companyId, row.id, treeControl)
          || await getExecutionBlocker(db, row.companyId, row.id)
          || await budgetBlock(row.companyId, agentId, { issueId: row.id, projectId: row.projectId })) { result.skipped += 1; continue; }

        // Refused wakes count too, so a task whose wake is always refused is not asked for ever.
        const refusals = Number(evidence.autoRecoveryRefusals ?? 0) || 0;
        const done = (await attemptsDone(row.companyId, agentId, row.id)) + refusals;
        if (done >= escalationRetryLimit(kind)) {
          result.exhausted += 1;
          if (dryRun) continue;
          // The mark first: a failing comment must not make the next pass write it again.
          await db.update(issueRecoveryActions).set({ evidence: { ...evidence, autoRecoveryExhausted: true, autoRecoveryExhaustedCommentId: comment?.id ?? null, autoRecoveryAttempts: done }, updatedAt: now })
            .where(eq(issueRecoveryActions.id, row.actionId));
          await issuesSvc.addComment(row.id,
            `${CLOSING_COMMENT_PREFIX}: it was restarted ${done} times and is blocked again. An operator has to decide the next step.`,
            {}, { authorType: "system" });
          continue;
        }
        const dueAt = (comment?.createdAt ?? now).getTime() + escalationRetryDelayMs(kind, done);
        if (now.getTime() < dueAt) { result.waiting += 1; continue; }

        if (dryRun) {
          const entry = readyByAgent.get(agentId) ?? { agentId, name: agent.name, adapterType: agent.adapterType, ready: 0 };
          entry.ready += 1;
          readyByAgent.set(agentId, entry);
          readyByKind[kind] = (readyByKind[kind] ?? 0) + 1;
          continue;
        }

        if (restartedAgents.has(agentId)) { result.waiting += 1; continue; }
        if (!inFlightCache.has(agentId)) inFlightCache.set(agentId, await agentHasRecoveryInFlight(row.companyId, agentId, now));
        if (inFlightCache.get(agentId)) { result.waiting += 1; continue; }
        // The load of the machine: no restart while the company already has many active runs, checked before each restart.
        if (overloadedCompanies.has(row.companyId) || (await activeRunCount(row.companyId)) >= maxRunning) {
          overloadedCompanies.add(row.companyId);
          result.waiting += 1;
          continue;
        }

        const owner = { id: row.id, companyId: row.companyId, assigneeAgentId: agentId };
        if (!(await stillBlockedWithOwner(owner, row.actionId))) { result.skipped += 1; continue; }

        const latestRunId = typeof evidence.latestRunId === "string" ? evidence.latestRunId : null;
        let wake: unknown = null;
        try {
          wake = await deps.enqueueWakeup(agentId, {
            source: "automation", triggerDetail: "system", reason: RECOVERY_WAKE_REASON,
            payload: { issueId: row.id, escalationKind: kind, ...(latestRunId ? { retryOfRunId: latestRunId } : {}) },
            idempotencyKey: `${RECOVERY_WAKE_REASON}:${row.id}:${done}`,
            requestedByActorType: "system", requestedByActorId: null,
            contextSnapshot: { issueId: row.id, taskId: row.id, wakeReason: RECOVERY_WAKE_REASON, escalationKind: kind, source: "recovery.escalation_recovered", ...(latestRunId ? { retryOfRunId: latestRunId } : {}) },
          });
        } catch (error) {
          log.warn({ err: error, issueId: row.id, agentId }, "escalation recovery: the wake failed");
        }
        if (!wake) {
          refusedUntil.set(row.id, now.getTime() + REFUSED_WAKE_COOLDOWN_MS);
          await db.update(issueRecoveryActions).set({ evidence: { ...evidence, autoRecoveryRefusals: refusals + 1 }, updatedAt: now })
            .where(eq(issueRecoveryActions.id, row.actionId));
          result.skipped += 1;
          continue;
        }
        restartedAgents.add(agentId);
        if (!(await settle(owner, row.actionId))) { result.skipped += 1; continue; }
        result.restored += 1;
        result.issueIds.push(row.id);
        await issuesSvc.addComment(row.id,
          "Paperclip is restarting this task with its original assignee: the cause of the block is gone or the wait has passed.",
          {}, { authorType: "system" });
        await logActivity(db, {
          companyId: row.companyId, actorType: "system", actorId: "recovery", agentId: null, runId: null,
          action: "issue.updated", entityType: "issue", entityId: row.id,
          details: { identifier: row.identifier, source: "recovery.escalation_recovered", escalationKind: kind,
            recoveryActionId: row.actionId, attempt: done + 1, assigneeAgentId: agentId, status: "todo", _previous: { status: "blocked" } },
        });
      } catch (error) {
        result.skipped += 1;
        log.warn({ err: error, issueId: row.id, agentId }, "escalation recovery: could not check this task, going on with the others");
      }
    }

    cursor = stoppedEarly ? lastProcessedId : rows.length >= checkLimit ? rows[rows.length - 1]!.id : null;
    result.refusedTracked = refusedUntil.size;

    if (dryRun) {
      const byAgent = [...readyByAgent.values()].sort((a, b) => b.ready - a.ready);
      result.dryRun = { ready: byAgent.reduce((sum, entry) => sum + entry.ready, 0), byKind: readyByKind, byAgent };
      log.info({ dryRun: result.dryRun, checked: result.checked, waiting: result.waiting, skipped: result.skipped, exhausted: result.exhausted },
        "escalation recovery dry run: tasks ready to restart (nothing was woken)");
    }
    return result;
  }
  return { reconcile };
}
