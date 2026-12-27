import { agentWakeupRequests, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";

/**
 * A wake row that points at a run (`run_id`) must never stay `queued` or
 * `claimed` once that run is terminal: a stale `claimed` row looks like live
 * work to Retry, the hand-off escalation and chat wakes, and suppresses them.
 */
const OPEN_WAKE_STATUSES = ["queued", "claimed"] as const;

export function wakeStatusForTerminalRun(runStatus: string): "completed" | "failed" | "skipped" {
  if (runStatus === "succeeded") return "completed";
  if (runStatus === "failed" || runStatus === "timed_out") return "failed";
  return "skipped";
}

/** Settles every open wake of one terminal run. Idempotent. */
export async function settleWakesForTerminalRun(
  db: Pick<Db, "update">,
  run: { id: string; companyId: string; status: string },
): Promise<number> {
  const now = new Date();
  const rows = await db.update(agentWakeupRequests).set({
    status: wakeStatusForTerminalRun(run.status),
    finishedAt: now,
    updatedAt: now,
  }).where(and(
    eq(agentWakeupRequests.companyId, run.companyId),
    eq(agentWakeupRequests.runId, run.id),
    inArray(agentWakeupRequests.status, [...OPEN_WAKE_STATUSES]),
  )).returning({ id: agentWakeupRequests.id });
  return rows.length;
}

/**
 * Repair for rows that were left open before the setter settled them. Runs in
 * bounded batches so a backlog cannot hold a long lock.
 */
export async function repairWakesOfTerminalRuns(db: Db, limit = 500): Promise<number> {
  const stale = await db.select({
    id: agentWakeupRequests.id,
    runStatus: heartbeatRuns.status,
  }).from(agentWakeupRequests)
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, agentWakeupRequests.runId))
    .where(and(
      inArray(agentWakeupRequests.status, [...OPEN_WAKE_STATUSES]),
      inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out"]),
    ))
    .limit(limit);
  let settled = 0;
  const now = new Date();
  for (const target of ["completed", "failed", "skipped"] as const) {
    const ids = stale.filter((row) => wakeStatusForTerminalRun(row.runStatus) === target).map((row) => row.id);
    if (ids.length === 0) continue;
    const rows = await db.update(agentWakeupRequests).set({ status: target, finishedAt: now, updatedAt: now })
      .where(and(inArray(agentWakeupRequests.id, ids), inArray(agentWakeupRequests.status, [...OPEN_WAKE_STATUSES])))
      .returning({ id: agentWakeupRequests.id });
    settled += rows.length;
  }
  return settled;
}
