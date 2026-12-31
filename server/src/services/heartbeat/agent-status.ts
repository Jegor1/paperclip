import { notifyStrandedAgentStatus } from "../live-run-recovery-notifications.js";
import { notifyAttentionRetentionWork } from "../retention-work-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { trackAgentFirstHeartbeat } from "@paperclipai/shared/telemetry";
import { getTelemetryClient } from "../../telemetry.js";
import { resolveTelemetryPerson, withTelemetryActor } from "../../telemetry-company-scope.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { publishLiveEvent } from "../live-events.js";
import { finishedIdleRun, finishedIdleWake, finishedFailedIdleLease } from "../idle-work-proof.js";

export type AgentRunOutcome = "succeeded" | "interrupted" | "failed" | "cancelled" | "timed_out";

/**
 * Status an agent settles to after a run finished. A failed run does not leave
 * the agent in `error` while a live successor run (queued or scheduled_retry)
 * exists: the work is already being retried, so `error` would be dishonest.
 */
export function settleAgentStatus(input: {
  runningCount: number;
  outcome: AgentRunOutcome;
  keepIdleOnFailure?: boolean;
  hasLiveSuccessor: boolean;
}): "running" | "idle" | "error" {
  if (input.runningCount > 0) return "running";
  if (
    input.outcome === "succeeded" ||
    input.outcome === "interrupted" ||
    input.outcome === "cancelled" ||
    (input.outcome === "failed" && input.keepIdleOnFailure) ||
    input.hasLiveSuccessor
  ) return "idle";
  return "error";
}

/**
 * Periodic reconcile: an agent stuck in `error` goes back to `idle` when it has
 * a live queued/scheduled_retry run, or a succeeded run newer than its last
 * status change. `error` does not block dispatch; this keeps the state honest.
 */
export async function reconcileErroredAgentStatuses(db: Db): Promise<{ cleared: number }> {
  return db.transaction(async (tx) => {
    const rows = await tx.update(agents).set({ status: "idle", errorReason: null, updatedAt: new Date() }).where(and(
      eq(agents.status, "error"), eq(agents.lifecycleState, "ready"),
      sql`(exists (select 1 from heartbeat_runs r where r.agent_id = ${agents.id} and r.status in ('queued','scheduled_retry'))
        or exists (select 1 from heartbeat_runs r where r.agent_id = ${agents.id} and r.status = 'succeeded' and r.finished_at > ${agents.updatedAt}))`,
    )).returning({ id: agents.id });
    if (rows.length > 0) await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    return { cleared: rows.length };
  });
}

const RECONCILIATION_GRACE_MS = 5 * 60_000;
const RECONCILIATION_BATCH_SIZE = 25;

function errorReason(reason: string | null | undefined) {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  return trimmed.length > 500 ? `${trimmed.slice(0, 499)}…` : trimmed;
}

function settledStatus(outcome: string | undefined) {
  return outcome === "failed" || outcome === "timed_out" ? "error" : "idle";
}

function publishStatus(agent: typeof agents.$inferSelect, outcome: string) {
  publishLiveEvent({
    companyId: agent.companyId,
    type: "agent.status",
    payload: {
      agentId: agent.id,
      status: agent.status,
      lastHeartbeatAt: agent.lastHeartbeatAt?.toISOString() ?? null,
      outcome,
    },
  });
}

export function settledAgentWorkCondition(liveRunIds: ReadonlySet<string>, now: Date) {
  const localRuns = liveRunIds.size > 0
    ? sql`AND NOT EXISTS (SELECT 1 FROM heartbeat_runs r
        WHERE r.id IN (${sql.join([...liveRunIds].map(id => sql`${id}::uuid`), sql`, `)})
          AND r.company_id = ${agents.companyId} AND r.agent_id = ${agents.id})`
    : sql``;
  return sql`NOT EXISTS (SELECT 1 FROM heartbeat_runs r
      WHERE r.company_id = ${agents.companyId} AND r.agent_id = ${agents.id}
        AND r.status IN ('running', 'queued'))
    AND NOT EXISTS (SELECT 1 FROM heartbeat_runs r
      WHERE r.company_id = ${agents.companyId} AND r.agent_id = ${agents.id}
        AND ((${sql.raw(finishedIdleRun("r"))}) IS NOT TRUE
          OR r.controller_lease_expires_at > ${now.toISOString()}::timestamptz))
    ${localRuns}
    AND NOT EXISTS (SELECT 1 FROM native_run_finalizations f
      JOIN heartbeat_runs r ON r.id = f.run_id AND r.company_id = f.company_id
      WHERE f.company_id = ${agents.companyId} AND r.agent_id = ${agents.id}
        AND (f.phase NOT IN ('committed', 'terminal_failure')
          OR f.lease_expires_at > ${now.toISOString()}::timestamptz OR f.next_attempt_at IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM environment_leases l
      JOIN heartbeat_runs r ON r.id = l.heartbeat_run_id AND r.company_id = l.company_id
      WHERE l.company_id = ${agents.companyId} AND r.agent_id = ${agents.id}
        AND ((l.status NOT IN ('released', 'expired')
            AND (${sql.raw(finishedFailedIdleLease("l"))}) IS NOT TRUE)
          OR COALESCE(l.metadata->>'pendingCleanupInFlight', 'false') <> 'false'
          OR COALESCE(l.metadata, '{}'::jsonb) ?| ARRAY['nativeWorkspaceExportResume', 'sandboxStopAndRetain']))
    AND NOT EXISTS (SELECT 1 FROM agent_wakeup_requests w
      WHERE w.company_id = ${agents.companyId} AND w.agent_id = ${agents.id}
        AND (${sql.raw(finishedIdleWake("w"))}) IS NOT TRUE)
    AND NOT EXISTS (SELECT 1 FROM agent_instruction_working_copies c
      WHERE c.company_id = ${agents.companyId} AND c.agent_id = ${agents.id}
        AND (c.state NOT IN ('saved', 'unchanged', 'resolved', 'unavailable', 'conflict')
          OR c.process_stopped_at IS NULL OR c.next_attempt_at IS NOT NULL
          OR c.receipt ? 'baseline' OR c.receipt->>'cleanupPending' = 'true'))`;
}

/** The heartbeat a write records when it settles an agent after its runs end
 * without finalizeAgentStatus: the settlement time, so the changed-rows agent
 * rule does not re-check the agent's backlog, but never a first heartbeat for
 * an agent that has none (that stays the first real one). */
export function settledHeartbeat(now: Date) {
  return sql`case when ${agents.lastHeartbeatAt} is null then null else ${now.toISOString()}::timestamptz end`;
}

export function createHeartbeatAgentStatus(db: Db) {
  async function finalizeAgentStatus(
    agentId: string,
    outcome: AgentRunOutcome,
    failureReason?: string | null,
    options?: { keepIdleOnFailure?: boolean; wasFirstHeartbeat?: boolean },
  ) {
    const result = await db.transaction(async (tx) => {
      const [existing] = await tx.select().from(agents)
        .where(eq(agents.id, agentId)).for("no key update");
      if (!existing || existing.lifecycleState !== "ready" ||
          existing.status === "paused" || existing.status === "terminated") return null;
      const [running] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, existing.companyId),
        eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running"),
      )).limit(1);
      // AGE-11875: a queued or scheduled_retry successor means the work is being retried.
      const [liveSuccessor] = running ? [] : await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, existing.companyId),
        eq(heartbeatRuns.agentId, agentId), inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]),
      )).limit(1);
      const nextStatus = settleAgentStatus({
        runningCount: running ? 1 : 0,
        outcome,
        keepIdleOnFailure: options?.keepIdleOnFailure,
        hasLiveSuccessor: Boolean(liveSuccessor),
      });
      const now = new Date();
      await notifyStrandedAgentStatus(tx, { companyId: existing.companyId, agentId });
      await notifyAttentionRetentionWork(tx, { companyId: existing.companyId, sourceKind: "agent_error_alert" });
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
      const [updated] = await tx.update(agents).set({
        status: nextStatus,
        errorReason: nextStatus === "error" ? errorReason(failureReason) : null,
        lastHeartbeatAt: now,
        updatedAt: now,
      }).where(and(eq(agents.id, agentId), eq(agents.companyId, existing.companyId),
        eq(agents.lifecycleState, "ready"))).returning();
      return { updated, isFirstHeartbeat: options?.wasFirstHeartbeat ?? !existing.lastHeartbeatAt };
    });
    if (!result?.updated) return;
    if (result.isFirstHeartbeat) {
      const client = getTelemetryClient();
      const person = resolveTelemetryPerson({ runOwnerUserId: result.updated.createdByUserId });
      if (client) withTelemetryActor({ companyId: result.updated.companyId, person }, () => trackAgentFirstHeartbeat(client, { agentRole: result.updated.role, agentId: result.updated.id }));
    }
    publishStatus(result.updated, outcome);
  }

  async function reconcileStrandedAgentStatuses(liveRunIds: () => ReadonlySet<string>, scope: { companyId?: string; agentId?: string; onDeferredDeadline?: (at: number) => void } = {}) {
    const now = new Date();
    const cutoff = new Date(now.getTime() - RECONCILIATION_GRACE_MS);
    const candidates = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      return tx.select({ id: agents.id, companyId: agents.companyId }).from(agents)
      .where(and(eq(agents.status, "running"), eq(agents.lifecycleState, "ready"),
        scope.companyId ? eq(agents.companyId, scope.companyId) : undefined,
        scope.agentId ? eq(agents.id, scope.agentId) : undefined,
        lte(agents.updatedAt, cutoff), settledAgentWorkCondition(liveRunIds(), now)))
      .orderBy(asc(agents.updatedAt), asc(agents.id)).limit(RECONCILIATION_BATCH_SIZE);
    });
    const reconciled: string[] = [];
    for (const candidate of candidates) {
      if (Date.now() - now.getTime() > 5_000) break;
      const publications: ActivityPublication[] = [];
      const updated = await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
        const [locked] = await tx.select({ id: agents.id }).from(agents).where(and(
          eq(agents.id, candidate.id), eq(agents.companyId, candidate.companyId),
        )).for("update", { skipLocked: true });
        if (!locked) {
          const [pending] = await tx.select({ id: agents.id }).from(agents).where(and(
            eq(agents.id, candidate.id), eq(agents.companyId, candidate.companyId),
          ));
          if (pending) scope.onDeferredDeadline?.(Date.now() + 30_000);
          return null;
        }
        const [current] = await tx.select().from(agents).where(and(
          eq(agents.id, candidate.id), eq(agents.companyId, candidate.companyId),
          eq(agents.status, "running"), eq(agents.lifecycleState, "ready"),
          lte(agents.updatedAt, cutoff), settledAgentWorkCondition(liveRunIds(), now),
        ));
        if (!current) return null;
        const [lastRun] = await tx.select({ status: heartbeatRuns.status, error: heartbeatRuns.error })
          .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, candidate.companyId),
            eq(heartbeatRuns.agentId, candidate.id)))
          .orderBy(desc(heartbeatRuns.finishedAt), desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
        const nextStatus = settledStatus(lastRun?.status);
        await notifyAttentionRetentionWork(tx, { companyId: candidate.companyId, sourceKind: "agent_error_alert" });
        // Settling the agent's runs records a heartbeat, as finalizeAgentStatus
        // does; see the agent rule in recovery/changed-tasks.ts.
        const [agent] = await tx.update(agents).set({ status: nextStatus,
          errorReason: nextStatus === "error" ? errorReason(lastRun?.error) : null, lastHeartbeatAt: settledHeartbeat(now), updatedAt: now,
        }).where(and(eq(agents.id, candidate.id), eq(agents.companyId, candidate.companyId),
          eq(agents.status, "running"), eq(agents.lifecycleState, "ready"))).returning();
        await logActivity(tx as unknown as Db, {
          companyId: candidate.companyId, actorType: "system", actorId: "system",
          action: "agent.status_reconciled", entityType: "agent", entityId: candidate.id,
          details: { previousStatus: "running", nextStatus, reason: "no_unsettled_execution" },
        }, publications);
        return agent;
      });
      if (!updated) continue;
      reconciled.push(updated.id);
      for (const publication of publications) publishActivity(publication);
      publishStatus(updated, "reconciled");
    }
    if (scope.companyId && scope.agentId && reconciled.length === 0 && scope.onDeferredDeadline) {
      const rows = await db.execute(sql`select min(deadline) as deadline from (
        select r.controller_lease_expires_at as deadline from heartbeat_runs r
          where r.company_id = ${scope.companyId} and r.agent_id = ${scope.agentId}
        union all
        select f.lease_expires_at as deadline from native_run_finalizations f
          inner join heartbeat_runs r on r.id = f.run_id and r.company_id = f.company_id
          where r.company_id = ${scope.companyId} and r.agent_id = ${scope.agentId}
      ) authority where deadline > ${now.toISOString()}::timestamptz`);
      const deadline = rows[0]?.deadline;
      if (deadline) {
        const at = deadline instanceof Date ? deadline.getTime() : Date.parse(String(deadline));
        if (Number.isFinite(at) && at > Date.now()) scope.onDeferredDeadline(at);
      }
    }
    return reconciled;
  }

  return { finalizeAgentStatus, reconcileStrandedAgentStatuses };
}
