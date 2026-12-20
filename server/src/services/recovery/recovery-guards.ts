import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, heartbeatRuns, issueRelations, issueThreadInteractions, issues } from "@paperclipai/db";

const ACTIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];

/** An open task still blocks this one: the block is a dependency, not a recovery gap. */
export async function hasOpenBlockers(db: Db, companyId: string, issueId: string) {
  const rows = await db.select({ id: issueRelations.issueId }).from(issueRelations)
    .innerJoin(issues, and(eq(issues.companyId, issueRelations.companyId), eq(issues.id, issueRelations.issueId)))
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.relatedIssueId, issueId),
      eq(issueRelations.type, "blocks"), notInArray(issues.status, ["done", "cancelled"]))).limit(1);
  return rows.length > 0;
}

/** A run or a wake is already live or queued for the task. */
export async function hasLiveOrQueuedWork(db: Db, companyId: string, issueId: string) {
  const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES),
    sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`)).limit(1);
  if (run) return true;
  const [wake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
    sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`)).limit(1);
  return Boolean(wake);
}

/** A thread interaction waits for a person and will wake the assignee when answered. */
export async function hasPendingInteraction(db: Db, companyId: string, issueId: string) {
  const [row] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
    eq(issueThreadInteractions.status, "pending"),
    inArray(issueThreadInteractions.continuationPolicy, ["wake_assignee", "wake_assignee_on_accept"]))).limit(1);
  return Boolean(row);
}
