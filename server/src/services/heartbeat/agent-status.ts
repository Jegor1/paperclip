import { and, eq, sql } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";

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
  const rows = await db.update(agents).set({ status: "idle", errorReason: null, updatedAt: new Date() }).where(and(
    eq(agents.status, "error"), eq(agents.lifecycleState, "ready"),
    sql`(exists (select 1 from heartbeat_runs r where r.agent_id = ${agents.id} and r.status in ('queued','scheduled_retry'))
      or exists (select 1 from heartbeat_runs r where r.agent_id = ${agents.id} and r.status = 'succeeded' and r.finished_at > ${agents.updatedAt}))`,
  )).returning({ id: agents.id });
  return { cleared: rows.length };
}
