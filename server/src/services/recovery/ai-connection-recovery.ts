import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents, agentWakeupRequests, heartbeatRuns, issueRecoveryActions, issueRelations, issueThreadInteractions, issues,
} from "@paperclipai/db";
import { aiRuntimeConnectionBindingSchema } from "@paperclipai/shared";
import { logActivity } from "../activity-log.js";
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

/** A change to the adapter, its settings or the runtime settings can give the agent a usable connection. */
export function agentUpdateTouchesAiConnection(patch: Record<string, unknown>) {
  return ["adapterType", "adapterConfig", "runtimeConfig"].some((key) => Object.prototype.hasOwnProperty.call(patch, key));
}

export type AiConnectionProbe = "ready" | "not_ready" | "unverifiable";
type Wakeup = (agentId: string, opts?: Record<string, unknown>) => Promise<unknown>;
type ProbeInput = { agent: typeof agents.$inferSelect; responsibleUserId: string | null };

const DEFAULT_LIMIT = 200;
const ACTIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];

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
  deps: { enqueueWakeup: Wakeup; probe?: (input: ProbeInput) => Promise<AiConnectionProbe> },
) {
  const recoveryActions = issueRecoveryActionService(db);
  const issuesSvc = issueService(db);
  const treeControl = issueTreeControlService(db);
  const probe = deps.probe ?? createDefaultAiConnectionProbe(db);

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

  async function hasPendingInteraction(companyId: string, issueId: string) {
    const [row] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
      eq(issueThreadInteractions.status, "pending"),
      inArray(issueThreadInteractions.continuationPolicy, ["wake_assignee", "wake_assignee_on_accept"]))).limit(1);
    return Boolean(row);
  }

  /** Consecutive failed runs for this task caused by the AI connection, newest first. */
  async function connectionFailureStreak(companyId: string, issueId: string) {
    const runs = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`))
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(10);
    let count = 0;
    for (const run of runs) {
      if (run.status !== "failed" || !isAiConnectionBlockFailure(run)) break;
      count += 1;
    }
    return { latest: runs[0] ?? null, count };
  }

  async function wakeAlreadyDelivered(companyId: string, key: string) {
    const [row] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, key),
      notInArray(agentWakeupRequests.status, ["skipped", "failed", "cancelled"]))).limit(1);
    return Boolean(row);
  }

  async function reconcile(opts: { agentId?: string; now?: Date; limit?: number } = {}) {
    const now = opts.now ?? new Date();
    const limit = opts.limit ?? DEFAULT_LIMIT;
    const result = { checked: 0, restored: 0, waiting: 0, skipped: 0, issueIds: [] as string[] };
    const rows = await db.select({ issue: issues, action: issueRecoveryActions })
      .from(issues)
      .innerJoin(issueRecoveryActions, and(eq(issueRecoveryActions.sourceIssueId, issues.id),
        eq(issueRecoveryActions.companyId, issues.companyId),
        inArray(issueRecoveryActions.status, ["active", "escalated"]), eq(issueRecoveryActions.cause, "configuration_incomplete")))
      .where(and(eq(issues.status, "blocked"), sql`${issues.assigneeAgentId} is not null`, sql`${issues.assigneeUserId} is null`,
        sql`${issues.hiddenAt} is null`, opts.agentId ? eq(issues.assigneeAgentId, opts.agentId) : undefined))
      .orderBy(asc(issues.updatedAt));
    const agentCache = new Map<string, typeof agents.$inferSelect | null>();
    const probeCache = new Map<string, AiConnectionProbe>();
    const invokableCache = new Map<string, boolean>();

    for (const { issue, action } of rows) {
      if (result.restored >= limit) break;
      result.checked += 1;
      const agentId = issue.assigneeAgentId!;
      const { latest: run, count } = await connectionFailureStreak(issue.companyId, issue.id);
      if (!run || run.status !== "failed" || !isAiConnectionBlockFailure(run) || action.evidence?.latestRunId !== run.id) { result.skipped += 1; continue; }

      if (!agentCache.has(agentId)) agentCache.set(agentId, await db.select().from(agents).where(eq(agents.id, agentId)).then((r) => r[0] ?? null));
      const agent = agentCache.get(agentId);
      if (!agent || agent.companyId !== issue.companyId) { result.skipped += 1; continue; }
      if (!invokableCache.has(agentId)) invokableCache.set(agentId, (await evaluateAgentInvokabilityFromDb(db, agent)).invokable);
      if (!invokableCache.get(agentId)) { result.skipped += 1; continue; }

      if (await openBlockers(issue.companyId, issue.id)
        || await hasLiveOrQueuedWork(issue.companyId, issue.id)
        || await hasPendingInteraction(issue.companyId, issue.id)
        || await isAutomaticRecoverySuppressedByPauseHold(db, issue.companyId, issue.id, treeControl)) { result.skipped += 1; continue; }

      const probeKey = `${agentId}:${run.responsibleUserId ?? ""}`;
      if (!probeCache.has(probeKey)) probeCache.set(probeKey, await probe({ agent, responsibleUserId: run.responsibleUserId ?? null }));
      const verdict = probeCache.get(probeKey)!;
      if (verdict === "not_ready") { result.waiting += 1; continue; }
      const finishedAt = run.finishedAt ?? run.createdAt;
      const dueAt = finishedAt.getTime() + aiConnectionRetryDelayMs(count, { unverifiable: verdict === "unverifiable" });
      if (now.getTime() < dueAt) { result.waiting += 1; continue; }

      const key = `ai_connection_recovered:${issue.id}:${run.id}`;
      let woken = await wakeAlreadyDelivered(issue.companyId, key);
      if (!woken) {
        try {
          const wake = await deps.enqueueWakeup(agentId, {
            source: "automation", triggerDetail: "system", reason: "ai_connection_recovered",
            payload: { issueId: issue.id, retryOfRunId: run.id }, idempotencyKey: key,
            requestedByActorType: "system", requestedByActorId: null,
            contextSnapshot: { issueId: issue.id, taskId: issue.id, wakeReason: "ai_connection_recovered", source: "recovery.ai_connection_recovered" },
          });
          woken = Boolean(wake) || await wakeAlreadyDelivered(issue.companyId, key);
        } catch {
          woken = false;
        }
      }
      if (!woken) { result.skipped += 1; continue; }

      const resolved = await recoveryActions.resolveActiveForIssue({ companyId: issue.companyId, sourceIssueId: issue.id, actionId: action.id,
        status: "resolved", outcome: "restored", resolutionNote: "AI connection usable again; the original assignee was woken." });
      if (resolved) {
        await issuesSvc.addComment(issue.id,
          "The AI connection is available again. Paperclip is resuming this task with its original assignee.",
          {}, { authorType: "system" });
        await logActivity(db, {
          companyId: issue.companyId, actorType: "system", actorId: "recovery", agentId: null, runId: null,
          action: "issue.updated", entityType: "issue", entityId: issue.id,
          details: { identifier: issue.identifier, source: "recovery.ai_connection_recovered", latestRunId: run.id,
            recoveryActionId: action.id, failedRuns: count, assigneeAgentId: agentId },
        });
      }
      result.restored += 1;
      result.issueIds.push(issue.id);
    }
    return result;
  }
  return { reconcile };
}
