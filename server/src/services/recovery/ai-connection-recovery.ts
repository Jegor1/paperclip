import { and, asc, eq, gt, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents, agentWakeupRequests, heartbeatRuns, issueRecoveryActions, issueRelations, issueThreadInteractions, issues,
} from "@paperclipai/db";
import { aiRuntimeConnectionBindingSchema } from "@paperclipai/shared";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { logger as defaultLogger } from "../../middleware/logger.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { aiConnectionService } from "../ai-connections.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { issueService } from "../issues.js";
import { issueTreeControlService } from "../issue-tree-control.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";

export const AI_CONNECTION_BLOCK_REASONS = [
  "ai_connection_unavailable",
  "ai_connection_missing",
  "ai_connection_default_missing",
  "ai_connection_incompatible",
  "ai_connection_responsible_user_missing",
  "ai_connection_credential_not_shared",
] as const;

const MIN = 60_000;
const DELAYS_MS = [2 * MIN, 10 * MIN, 30 * MIN, 120 * MIN, 360 * MIN];

/** Wait after the Nth consecutive failed run. Pools and routers cannot be probed, so they start at 10 minutes. */
export function aiConnectionRetryDelayMs(failures: number, opts: { unverifiable?: boolean } = {}) {
  const index = Math.min(Math.max(failures, 1), DELAYS_MS.length) - 1 + (opts.unverifiable ? 1 : 0);
  return DELAYS_MS[Math.min(index, DELAYS_MS.length - 1)]!;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function isAiConnectionBlockFailure(run: { errorCode?: string | null; resultJson?: unknown }) {
  if (run.errorCode !== "configuration_incomplete") return false;
  const gap = record(record(run.resultJson)?.configurationIncomplete);
  if (!gap) return false;
  const known = (value: unknown) => AI_CONNECTION_BLOCK_REASONS.some((reason) => reason === value);
  return known(gap.reason) || known(gap.selectionFailure);
}

const DEFAULT_LIMIT = 10;
const DEFAULT_CHECK_LIMIT = 200;

/** Limits come from the environment so an operator can slow the restart of a large backlog without a new build. */
export function readAiConnectionRecoveryConfig(env: Record<string, string | undefined> = process.env) {
  const positive = (raw: string | undefined, fallback: number) => {
    const value = Number.parseInt(raw ?? "", 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    limit: positive(env.PAPERCLIP_AI_CONNECTION_RECOVERY_MAX_PER_PASS, DEFAULT_LIMIT),
    checkLimit: positive(env.PAPERCLIP_AI_CONNECTION_RECOVERY_MAX_CHECKED, DEFAULT_CHECK_LIMIT),
    dryRun: ["1", "true", "yes"].includes((env.PAPERCLIP_AI_CONNECTION_RECOVERY_DRY_RUN ?? "").toLowerCase()),
  };
}

/** A change to the adapter, its settings or the runtime settings can give the agent a usable connection. */
export function agentUpdateTouchesAiConnection(patch: Record<string, unknown>) {
  return ["adapterType", "adapterConfig", "runtimeConfig"].some((key) => Object.prototype.hasOwnProperty.call(patch, key));
}

export type AiConnectionProbe = "ready" | "not_ready" | "unverifiable";
type Wakeup = (agentId: string, opts?: Record<string, unknown>) => Promise<unknown>;
type ProbeInput = { agent: typeof agents.$inferSelect; responsibleUserId: string | null };
type Log = { info: (obj: Record<string, unknown>, msg: string) => void; warn: (obj: Record<string, unknown>, msg: string) => void };

const ACTIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];
const RECOVERY_WAKE_REASON = "ai_connection_recovered";
const STREAK_WINDOW = 5; // the longest wait is reached at the 5th consecutive failure
const CLASSIFICATION_CACHE_MAX = 5000;
const REFUSED_WAKE_COOLDOWN_MS = 10 * 60_000;
const AI_CONNECTION_NEXT_ACTION =
  "Restore the selected AI connection. Paperclip checks it and wakes the original assignee automatically once it is usable.";

/**
 * Read-only check of the agent's AI connection, with the same rules the next run applies.
 * An agent with no managed connection runs on its own adapter login, so it is ready.
 * A pool or router picks its account only when a run starts, so it cannot be checked without effects.
 */
export function createDefaultAiConnectionProbe(db: Db) {
  return async ({ agent, responsibleUserId }: ProbeInput): Promise<AiConnectionProbe> => {
    const saved = (agent.runtimeConfig as Record<string, unknown> | null)?.aiConnection;
    if (!saved) return "ready";
    const parsed = aiRuntimeConnectionBindingSchema.safeParse(saved);
    if (!parsed.success) return "not_ready";
    if (parsed.data.mode === "router") return "unverifiable";
    const config = (agent.adapterConfig ?? {}) as Record<string, unknown>;
    try {
      await aiConnectionService(db).select({
        companyId: agent.companyId, userId: responsibleUserId, agentId: agent.id, adapterType: agent.adapterType,
        model: config.model, runnerProvider: config.provider, acpxAgent: config.acpxAgent, binding: parsed.data,
      });
      return "ready";
    } catch {
      return "not_ready";
    }
  };
}

export function aiConnectionRecoveryService(
  db: Db,
  deps: { enqueueWakeup: Wakeup; probe?: (input: ProbeInput) => Promise<AiConnectionProbe>; logger?: Log },
) {
  const recoveryActions = issueRecoveryActionService(db);
  const issuesSvc = issueService(db);
  const treeControl = issueTreeControlService(db);
  const probe = deps.probe ?? createDefaultAiConnectionProbe(db);
  const log: Log = deps.logger ?? defaultLogger;
  // Rotating cursor: a pass that stops at `checkLimit` goes on from there on the next pass.
  let cursor: string | null = null;
  // A final run never changes class, so the (large) result is read once.
  const classification = new Map<string, boolean>();
  // A wake the queue refused is not asked again on every pass.
  const refusedUntil = new Map<string, number>();
  const reasonList = sql.join(AI_CONNECTION_BLOCK_REASONS.map((reason) => sql`${reason}`), sql`, `);
  const failureSql = sql`(r.error_code = 'configuration_incomplete' and (
      r.result_json #>> '{configurationIncomplete,reason}' in (${reasonList})
      or r.result_json #>> '{configurationIncomplete,selectionFailure}' in (${reasonList})))`;

  async function isConnectionFailure(companyId: string, runId: string) {
    const cached = classification.get(runId);
    if (cached !== undefined) return cached;
    const rows = await db.execute(sql`select ${failureSql} as fail from heartbeat_runs r where r.id = ${runId} and r.company_id = ${companyId}`) as unknown as Array<{ fail: boolean | null }>;
    const value = Boolean(rows[0]?.fail);
    if (classification.size >= CLASSIFICATION_CACHE_MAX) classification.clear();
    classification.set(runId, value);
    return value;
  }

  /** The run named by the recovery action, with light columns only. */
  async function loadRun(companyId: string, runId: string) {
    const [run] = await db.select({
      id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status,
      createdAt: heartbeatRuns.createdAt, finishedAt: heartbeatRuns.finishedAt, responsibleUserId: heartbeatRuns.responsibleUserId,
    }).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)));
    return run ?? null;
  }

  /** Older connection failures were assigned to the board without an observable automatic recovery path. */
  async function ownConnectionRecovery(companyId: string, issueId: string, actionId: string) {
    const [updated] = await db.update(issueRecoveryActions).set({
      ownerType: "system",
      ownerAgentId: null,
      ownerUserId: null,
      nextAction: AI_CONNECTION_NEXT_ACTION,
      monitorPolicy: { type: "ai_connection_recovery" },
      updatedAt: new Date(),
    }).where(and(
      eq(issueRecoveryActions.id, actionId), eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.sourceIssueId, issueId), eq(issueRecoveryActions.cause, "configuration_incomplete"),
      inArray(issueRecoveryActions.status, ["active", "escalated"]), eq(issueRecoveryActions.ownerType, "board"),
    )).returning({ id: issueRecoveryActions.id });
    if (updated) await logActivity(db, {
      companyId, actorType: "system", actorId: "recovery", agentId: null, runId: null,
      action: "issue.updated", entityType: "issue", entityId: issueId,
      details: { source: "recovery.ai_connection_owner", recoveryActionId: actionId, ownerType: "system" },
    });
  }

  /** Consecutive failed runs of this agent for this task caused by the AI connection (cancelled runs and other agents do not count). */
  async function failureStreak(companyId: string, agentId: string, issueId: string) {
    const rows = await db.execute(sql`
      with recent as (
        select r.id, r.status, ${failureSql} as fail, row_number() over (order by r.created_at desc, r.id desc) as rn
        from heartbeat_runs r
        where r.company_id = ${companyId} and r.agent_id = ${agentId}
          and r.context_snapshot ->> 'issueId' = ${issueId} and r.status <> 'cancelled'
        order by r.created_at desc, r.id desc limit ${STREAK_WINDOW})
      select (select id from recent where rn = 1) as latest_id,
             coalesce((select min(rn) - 1 from recent where status <> 'failed' or not coalesce(fail, false)),
                      (select count(*) from recent))::int as streak`) as unknown as Array<{ latest_id: string | null; streak: number }>;
    return { latestId: rows[0]?.latest_id ?? null, streak: Number(rows[0]?.streak ?? 0) };
  }

  async function openBlockers(companyId: string, issueId: string) {
    const rows = await db.select({ id: issueRelations.issueId }).from(issueRelations)
      .innerJoin(issues, and(eq(issues.companyId, issueRelations.companyId), eq(issues.id, issueRelations.issueId)))
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.relatedIssueId, issueId),
        eq(issueRelations.type, "blocks"), notInArray(issues.status, ["done", "cancelled"]))).limit(1);
    return rows.length > 0;
  }

  async function hasLiveOrQueuedWork(companyId: string, issueId: string) {
    const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`)).limit(1);
    if (run) return true;
    const [wake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`)).limit(1);
    return Boolean(wake);
  }

  /** Waiting for a person: any card except the "reconnect your AI account" card that the failed run itself opened. */
  async function hasPendingInteraction(companyId: string, issueId: string) {
    const [row] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
      eq(issueThreadInteractions.status, "pending"),
      inArray(issueThreadInteractions.continuationPolicy, ["wake_assignee", "wake_assignee_on_accept"]),
      sql`not (${issueThreadInteractions.kind} = 'connection_intent' and ${issueThreadInteractions.payload} ->> 'purpose' = 'ai')`)).limit(1);
    return Boolean(row);
  }

  /** One recovery restart per agent at a time: a wake still queued, or a run of that wake still active. */
  async function agentHasRecoveryInFlight(companyId: string, agentId: string) {
    const [wake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
      eq(agentWakeupRequests.status, "queued"), eq(agentWakeupRequests.reason, RECOVERY_WAKE_REASON))).limit(1);
    if (wake) return true;
    const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES),
      sql`${heartbeatRuns.contextSnapshot} ->> 'wakeReason' = ${RECOVERY_WAKE_REASON}`)).limit(1);
    return Boolean(run);
  }

  /** The task is still blocked, with the same assignee and the same active action: nothing changed while we were checking. */
  async function stillBlockedWithOwner(issue: { id: string; companyId: string; assigneeAgentId: string }, actionId: string) {
    const [current] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues)
      .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)));
    if (!current || current.status !== "blocked" || current.assigneeAgentId !== issue.assigneeAgentId) return false;
    const [action] = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.id, actionId), inArray(issueRecoveryActions.status, ["active", "escalated"])));
    return Boolean(action);
  }

  /**
   * Runs after the wake is queued. The task goes to `todo` and its action closes in one transaction, and the reconnect card
   * is retired. A task that the queued run already moved to `in_progress` only loses its action and card.
   * If the run is cancelled later (for example the agent is paused), the task is `todo` or `in_progress` with a newer run
   * and the stranded-work reconciler owns it. A task left `blocked` with a closed action would be orphaned.
   */
  async function settle(issue: { id: string; companyId: string; assigneeAgentId: string }, actionId: string) {
    const publications: ActivityPublication[] = [];
    const settled = await db.transaction(async (tx) => {
      const [locked] = await tx.select({ id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues)
        .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId))).for("update");
      if (!locked || locked.assigneeAgentId !== issue.assigneeAgentId || !["blocked", "todo", "in_progress"].includes(locked.status)) return false;
      const resolved = await recoveryActions.resolveActiveForIssue({ companyId: issue.companyId, sourceIssueId: issue.id, actionId,
        status: "resolved", outcome: "restored", resolutionNote: "AI connection usable again; the task went back to its original assignee." }, tx);
      if (!resolved) return false;
      if (locked.status === "blocked") await issuesSvc.update(issue.id, { status: "todo", companyGuard: issue.companyId }, tx, publications);
      const now = new Date();
      await tx.update(issueThreadInteractions).set({ status: "expired", resolvedAt: now, updatedAt: now,
        result: { version: 1, outcome: "expired", reason: "The AI connection is usable again, so Paperclip resumed the task." } as never })
        .where(and(eq(issueThreadInteractions.companyId, issue.companyId), eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "connection_intent"), eq(issueThreadInteractions.status, "pending"),
          sql`${issueThreadInteractions.payload} ->> 'purpose' = 'ai'`));
      return true;
    });
    for (const publication of publications) publishActivity(publication);
    return settled;
  }

  async function reconcile(opts: {
    agentId?: string; now?: Date; limit?: number; checkLimit?: number; dryRun?: boolean; env?: Record<string, string | undefined>;
  } = {}) {
    const config = readAiConnectionRecoveryConfig(opts.env ?? process.env);
    const now = opts.now ?? new Date();
    const limit = opts.limit ?? config.limit;
    const dryRun = opts.dryRun ?? config.dryRun;
    const checkLimit = dryRun ? Number.MAX_SAFE_INTEGER : opts.checkLimit ?? config.checkLimit;
    const result = {
      checked: 0, restored: 0, waiting: 0, skipped: 0, issueIds: [] as string[],
      dryRun: undefined as undefined | { ready: number; byAgent: Array<{ agentId: string; name: string; adapterType: string; ready: number }> },
    };
    const readyByAgent = new Map<string, { agentId: string; name: string; adapterType: string; ready: number }>();

    const rows = await db.select({
      id: issues.id, companyId: issues.companyId, identifier: issues.identifier, assigneeAgentId: issues.assigneeAgentId,
      actionId: issueRecoveryActions.id, evidence: issueRecoveryActions.evidence,
    }).from(issues)
      .innerJoin(issueRecoveryActions, and(eq(issueRecoveryActions.sourceIssueId, issues.id),
        eq(issueRecoveryActions.companyId, issues.companyId),
        inArray(issueRecoveryActions.status, ["active", "escalated"]), eq(issueRecoveryActions.cause, "configuration_incomplete")))
      .where(and(eq(issues.status, "blocked"), sql`${issues.assigneeAgentId} is not null`, sql`${issues.assigneeUserId} is null`,
        sql`${issues.hiddenAt} is null`,
        opts.agentId ? eq(issues.assigneeAgentId, opts.agentId) : cursor ? gt(issues.id, cursor) : undefined))
      .orderBy(asc(issues.id)).limit(checkLimit);
    if (!opts.agentId) cursor = rows.length >= checkLimit ? rows[rows.length - 1]!.id : null;

    const agentCache = new Map<string, typeof agents.$inferSelect | null>();
    const invokableCache = new Map<string, boolean>();
    const probeCache = new Map<string, AiConnectionProbe>();
    const inFlightCache = new Map<string, boolean>();
    const restartedAgents = new Set<string>();

    for (const row of rows) {
      if (!dryRun && result.restored >= limit) break;
      result.checked += 1;
      const agentId = row.assigneeAgentId!;
      if ((refusedUntil.get(row.id) ?? 0) > now.getTime()) { result.waiting += 1; continue; }
      try {
        const latestRunId = typeof row.evidence?.latestRunId === "string" ? row.evidence.latestRunId : null;
        const run = latestRunId ? await loadRun(row.companyId, latestRunId) : null;
        if (!run || run.status !== "failed" || run.agentId !== agentId || !(await isConnectionFailure(row.companyId, run.id))) { result.skipped += 1; continue; }
        if (!dryRun) await ownConnectionRecovery(row.companyId, row.id, row.actionId);

        if (!agentCache.has(agentId)) agentCache.set(agentId, await db.select().from(agents).where(eq(agents.id, agentId)).then((r) => r[0] ?? null));
        const agent = agentCache.get(agentId);
        if (!agent || agent.companyId !== row.companyId) { result.skipped += 1; continue; }
        if (!invokableCache.has(agentId)) invokableCache.set(agentId, (await evaluateAgentInvokabilityFromDb(db, agent)).invokable);
        if (!invokableCache.get(agentId)) { result.skipped += 1; continue; }

        const probeKey = `${agentId}:${run.responsibleUserId ?? ""}`;
        if (!probeCache.has(probeKey)) probeCache.set(probeKey, await probe({ agent, responsibleUserId: run.responsibleUserId ?? null }));
        const verdict = probeCache.get(probeKey)!;
        if (verdict === "not_ready") { result.waiting += 1; continue; }

        const { latestId, streak } = await failureStreak(row.companyId, agentId, row.id);
        if (latestId !== run.id) { result.skipped += 1; continue; }
        const dueAt = (run.finishedAt ?? run.createdAt).getTime() + aiConnectionRetryDelayMs(streak, { unverifiable: verdict === "unverifiable" });
        if (now.getTime() < dueAt) { result.waiting += 1; continue; }

        if (await openBlockers(row.companyId, row.id)
          || await hasLiveOrQueuedWork(row.companyId, row.id)
          || await hasPendingInteraction(row.companyId, row.id)
          || await isAutomaticRecoverySuppressedByPauseHold(db, row.companyId, row.id, treeControl)) { result.skipped += 1; continue; }

        if (dryRun) {
          const entry = readyByAgent.get(agentId) ?? { agentId, name: agent.name, adapterType: agent.adapterType, ready: 0 };
          entry.ready += 1;
          readyByAgent.set(agentId, entry);
          continue;
        }

        if (restartedAgents.has(agentId)) { result.waiting += 1; continue; }
        if (!inFlightCache.has(agentId)) inFlightCache.set(agentId, await agentHasRecoveryInFlight(row.companyId, agentId));
        if (inFlightCache.get(agentId)) { result.waiting += 1; continue; }

        const owner = { id: row.id, companyId: row.companyId, assigneeAgentId: agentId };
        if (!(await stillBlockedWithOwner(owner, row.actionId))) { result.skipped += 1; continue; }

        // The wake goes first and is idempotent. If the queue refuses it, nothing has changed: the task stays blocked
        // with its action and this service waits before it asks again.
        let wake: unknown = null;
        try {
          wake = await deps.enqueueWakeup(agentId, {
            source: "automation", triggerDetail: "system", reason: RECOVERY_WAKE_REASON,
            payload: { issueId: row.id, retryOfRunId: run.id },
            idempotencyKey: `${RECOVERY_WAKE_REASON}:${row.id}:${run.id}`,
            requestedByActorType: "system", requestedByActorId: null,
            // retryOfRunId lets the run seed inherit the responsible user of the failed run.
            contextSnapshot: { issueId: row.id, taskId: row.id, wakeReason: RECOVERY_WAKE_REASON, retryOfRunId: run.id, source: "recovery.ai_connection_recovered" },
          });
        } catch (error) {
          log.warn({ err: error, issueId: row.id, agentId }, "ai-connection recovery: the wake failed");
        }
        if (!wake) {
          refusedUntil.set(row.id, now.getTime() + REFUSED_WAKE_COOLDOWN_MS);
          result.skipped += 1;
          continue;
        }
        restartedAgents.add(agentId);
        if (!(await settle(owner, row.actionId))) { result.skipped += 1; continue; }
        result.restored += 1;
        result.issueIds.push(row.id);
        await issuesSvc.addComment(row.id,
          "The AI connection is available again. Paperclip is resuming this task with its original assignee.",
          {}, { authorType: "system" });
        await logActivity(db, {
          companyId: row.companyId, actorType: "system", actorId: "recovery", agentId: null, runId: null,
          action: "issue.updated", entityType: "issue", entityId: row.id,
          details: { identifier: row.identifier, source: "recovery.ai_connection_recovered", latestRunId: run.id,
            recoveryActionId: row.actionId, failedRuns: streak, assigneeAgentId: agentId, status: "todo", _previous: { status: "blocked" } },
        });
      } catch (error) {
        result.skipped += 1;
        log.warn({ err: error, issueId: row.id, agentId }, "ai-connection recovery: could not check this task, going on with the others");
      }
    }

    if (dryRun) {
      const byAgent = [...readyByAgent.values()].sort((a, b) => b.ready - a.ready);
      result.dryRun = { ready: byAgent.reduce((sum, entry) => sum + entry.ready, 0), byAgent };
      log.info({ dryRun: result.dryRun, checked: result.checked, waiting: result.waiting, skipped: result.skipped },
        "ai-connection recovery dry run: tasks ready to restart (nothing was woken)");
    }
    return result;
  }
  return { reconcile };
}
