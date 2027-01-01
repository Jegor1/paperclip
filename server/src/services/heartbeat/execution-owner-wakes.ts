import { agentWakeupRequests, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

/**
 * A wake that meets "the previous execution has not released its environment
 * lease" is not a no-op: the work it names is still due once the lease goes.
 * It used to be stored as terminal `skipped`, so a timer wake that landed in
 * that window was lost and nothing ever resumed the issue. It is stored as
 * `deferred_issue_execution` instead and promoted when the owner is gone.
 */
export const EXECUTION_OWNER_BLOCKER_CAUSE = "execution_owner_active";

type WakeRequest = typeof agentWakeupRequests.$inferInsert;

export async function deferWakeBehindExecutionOwner(
  tx: Db,
  input: {
    issueId: string;
    request: WakeRequest;
    blockerCause: string;
    condition: Record<string, unknown>;
    coalesce: boolean;
  },
): Promise<{ created: boolean }> {
  const { request, issueId } = input;
  if (input.coalesce) {
    const [existing] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, request.companyId),
      eq(agentWakeupRequests.agentId, request.agentId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
      sql`${agentWakeupRequests.payload}->'executionWait'->>'blockerCause' = ${input.blockerCause}`,
      request.reason ? eq(agentWakeupRequests.reason, request.reason) : undefined,
    )).limit(1);
    if (existing) {
      await tx.update(agentWakeupRequests).set({
        coalescedCount: sql`${agentWakeupRequests.coalescedCount} + 1`,
      }).where(and(eq(agentWakeupRequests.companyId, request.companyId), eq(agentWakeupRequests.id, existing.id)));
      return { created: false };
    }
  }
  await tx.insert(agentWakeupRequests).values({
    ...request,
    status: "deferred_issue_execution",
    runId: null,
    finishedAt: null,
    payload: {
      ...request.payload,
      issueId,
      executionWait: { ...input.condition, blockerCause: input.blockerCause },
    },
  });
  return { created: true };
}

type PromoteDeps = {
  getExecutionBlocker: (db: Db, companyId: string, issueId: string) => Promise<unknown | null>;
  /** Runs the normal release admission for the finished run (drains deferred wakes). */
  releaseRun: (run: { id: string; companyId: string }) => Promise<unknown>;
};

/**
 * Promotes the wakes deferred behind an execution owner for one issue, once no
 * blocker is left. Returns true when a release pass was started.
 */
export async function promoteWakesDeferredBehindExecutionOwner(
  db: Db,
  target: { companyId: string; issueId: string },
  deps: PromoteDeps,
): Promise<boolean> {
  const [pending] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, target.companyId),
    eq(agentWakeupRequests.status, "deferred_issue_execution"),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${target.issueId}`,
    sql`${agentWakeupRequests.payload}->'executionWait'->>'blockerCause' = ${EXECUTION_OWNER_BLOCKER_CAUSE}`,
  )).limit(1);
  if (!pending) return false;
  if (await deps.getExecutionBlocker(db, target.companyId, target.issueId)) return false;
  const [latest] = await db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, target.companyId),
    sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${target.issueId}`,
    inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out"]),
  )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  if (!latest) return false;
  await deps.releaseRun(latest);
  return true;
}

/** Periodic safety net for every release path (orphan and pending-cleanup sweeps included). */
export async function promoteAllWakesDeferredBehindExecutionOwner(db: Db, deps: PromoteDeps, limit = 50): Promise<number> {
  const rows = await db.selectDistinct({
    companyId: agentWakeupRequests.companyId,
    issueId: sql<string>`${agentWakeupRequests.payload}->>'issueId'`,
  }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.status, "deferred_issue_execution"),
    sql`${agentWakeupRequests.payload}->'executionWait'->>'blockerCause' = ${EXECUTION_OWNER_BLOCKER_CAUSE}`,
    sql`${agentWakeupRequests.payload}->>'issueId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
  )).limit(limit);
  let promoted = 0;
  for (const row of rows) {
    if (await promoteWakesDeferredBehindExecutionOwner(db, row, deps).catch(() => false)) promoted += 1;
  }
  return promoted;
}
