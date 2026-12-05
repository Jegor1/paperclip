import { and, count, eq, gt, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { conflict, forbidden, notFound } from "../errors.js";

// One authorised maintenance job, AGE-7038. Do not broaden this into a SQL or
// arbitrary recovery-action deletion interface.
export const CANCELLED_WAIT_CLEANUP_ISSUE_ID = "865399fb-da5e-4c32-8bfa-2a0e00170d42";
const CLEANUP_COMPANY_ID = "c924008f-c695-4f65-bd1a-9b77069cac37";
export const CANCELLED_WAIT_KIND = "deliberate_wait_without_target";
export const CANCELLED_WAIT_STATUS = "cancelled";

export function cancelledWaitPredicate(companyId: string, cutoff?: Date) {
  return and(
    eq(issueRecoveryActions.companyId, companyId),
    eq(issueRecoveryActions.kind, CANCELLED_WAIT_KIND),
    eq(issueRecoveryActions.status, CANCELLED_WAIT_STATUS),
    cutoff ? lte(issueRecoveryActions.createdAt, cutoff) : undefined,
  );
}

export async function assertCancelledWaitCleanupOperator(db: Db, input: {
  companyId: string;
  agentId: string | null | undefined;
  runId: string | null | undefined;
  actorSource: "agent_jwt" | "agent_key";
}) {
  if (input.companyId !== CLEANUP_COMPANY_ID || !input.agentId || !input.runId || input.actorSource !== "agent_jwt") {
    throw forbidden("AGE-7038 operator run required");
  }
  const [task] = await db.select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status })
    .from(issues).where(and(eq(issues.id, CANCELLED_WAIT_CLEANUP_ISSUE_ID), eq(issues.companyId, input.companyId))).limit(1);
  if (!task) throw notFound("AGE-7038 maintenance task not found");
  const [run] = await db.select({ issueId: heartbeatRuns.issueId, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId))).limit(1);
  if (task.assigneeAgentId !== input.agentId || run?.agentId !== input.agentId || run?.issueId !== CANCELLED_WAIT_CLEANUP_ISSUE_ID || run?.status !== "running") {
    throw forbidden("Only the running, assigned AGE-7038 run may perform this maintenance");
  }
  if (task.status === "done" || task.status === "cancelled") throw conflict("AGE-7038 is already closed");
}

export async function countCancelledWaits(db: Db, companyId: string, cutoff = new Date()) {
  const since = new Date(cutoff.getTime() - 24 * 60 * 60 * 1000);
  const [row] = await db.select({
    total: count(),
    createdLast24Hours: sql<number>`count(*) filter (where ${issueRecoveryActions.createdAt} > ${since.toISOString()})::int`,
  }).from(issueRecoveryActions).where(cancelledWaitPredicate(companyId, cutoff));
  return {
    kind: CANCELLED_WAIT_KIND,
    status: CANCELLED_WAIT_STATUS,
    measuredAt: cutoff.toISOString(),
    total: row?.total ?? 0,
    createdLast24Hours: row?.createdLast24Hours ?? 0,
  };
}

export async function measureCancelledWaits(db: Db, input: { companyId: string; agentId: string; runId: string }) {
  const measured = await countCancelledWaits(db, input.companyId);
  await db.insert(activityLog).values({
    companyId: input.companyId,
    actorType: "agent",
    actorId: input.agentId,
    agentId: input.agentId,
    runId: input.runId,
    action: "issue_recovery_actions.cancelled_deliberate_wait_measured",
    entityType: "issue",
    entityId: CANCELLED_WAIT_CLEANUP_ISSUE_ID,
    details: measured,
  });
  return measured;
}

export async function assertRecordedMeasurement(db: Db, input: {
  companyId: string; runId: string; measuredAt: Date; expectedCount: number;
}) {
  const [record] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, input.companyId),
    eq(activityLog.runId, input.runId),
    eq(activityLog.action, "issue_recovery_actions.cancelled_deliberate_wait_measured"),
    eq(activityLog.entityId, CANCELLED_WAIT_CLEANUP_ISSUE_ID),
    sql`${activityLog.details}->>'measuredAt' = ${input.measuredAt.toISOString()}`,
    sql`(${activityLog.details}->>'total')::int = ${input.expectedCount}`,
  )).limit(1);
  if (!record) throw conflict("No matching count was recorded for this AGE-7038 run");
}

export async function* exportCancelledWaits(db: Db, companyId: string, cutoff: Date) {
  let cursor: string | undefined;
  while (true) {
    const rows = await db.select().from(issueRecoveryActions).where(and(
      cancelledWaitPredicate(companyId, cutoff),
      cursor ? gt(issueRecoveryActions.id, cursor) : undefined,
    )).orderBy(issueRecoveryActions.id).limit(500);
    if (rows.length === 0) return;
    for (const row of rows) yield row;
    cursor = rows[rows.length - 1]!.id;
  }
}

export async function deleteMeasuredCancelledWaits(db: Db, input: {
  companyId: string;
  measuredAt: Date;
  expectedCount: number;
  agentId: string;
  runId: string;
}) {
  if (input.expectedCount < 1 || input.measuredAt.getTime() > Date.now()) {
    throw conflict("A positive, previously measured count and past measurement time are required");
  }
  await assertRecordedMeasurement(db, input);
  return db.transaction(async (tx) => {
    const [before] = await tx.select({ total: count() }).from(issueRecoveryActions)
      .where(cancelledWaitPredicate(input.companyId, input.measuredAt));
    if (before?.total !== input.expectedCount) throw conflict("Measured set changed; count again before deletion");
    const deleted = await tx.delete(issueRecoveryActions)
      .where(cancelledWaitPredicate(input.companyId, input.measuredAt))
      .returning({ id: issueRecoveryActions.id });
    if (deleted.length !== input.expectedCount) throw conflict("Measured set changed during deletion; transaction rolled back");
    const [remaining] = await tx.select({ total: count() }).from(issueRecoveryActions)
      .where(cancelledWaitPredicate(input.companyId));
    await tx.insert(activityLog).values({
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.agentId,
      agentId: input.agentId,
      runId: input.runId,
      action: "issue_recovery_actions.cancelled_deliberate_wait_cleanup",
      entityType: "issue",
      entityId: CANCELLED_WAIT_CLEANUP_ISSUE_ID,
      details: {
        kind: CANCELLED_WAIT_KIND,
        status: CANCELLED_WAIT_STATUS,
        measuredAt: input.measuredAt.toISOString(),
        measuredCount: input.expectedCount,
        deletedCount: deleted.length,
        remainingCount: remaining?.total ?? 0,
      },
    });
    return { deletedCount: deleted.length, remainingCount: remaining?.total ?? 0 };
  });
}
