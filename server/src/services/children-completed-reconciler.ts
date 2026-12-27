import { agentWakeupRequests, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { logger } from "../middleware/logger.js";

/**
 * The "all children are closed" wake of a parent is built in memory by the
 * issues route only. A child closed by any service path (recovery, cleanup,
 * routines, imports) never woke its parent, which then sat forever. This
 * reconciler wakes the assignee of every open parent whose children are all
 * terminal and which has had no run and no wake since the last child changed.
 */
export const CHILDREN_COMPLETED_RECONCILER_INTERVAL_MS = 60_000;

type Deps = {
  issues: { getWakeableParentAfterChildCompletion: (parentId: string) => Promise<null | {
    id: string; assigneeAgentId: string; childIssueIds: string[]; childIssueSummaries: unknown;
    childIssueSummaryTruncated: boolean; onboardingCompletion: boolean;
  }> };
  enqueueWakeup: (agentId: string, opts: Record<string, unknown>) => Promise<unknown>;
};

export async function reconcileParentsOfCompletedChildren(
  db: Db,
  deps: Deps,
  options: { minAgeMs?: number; limit?: number; companyId?: string } = {},
): Promise<number> {
  const minAgeMs = options.minAgeMs ?? 2 * 60_000;
  const limit = options.limit ?? 50;
  const rows = await db.execute<{ id: string; company_id: string; assignee_agent_id: string; last_child_at: Date | string }>(sql`
    select p.id, p.company_id, p.assignee_agent_id, c.last_child_at
    from ${issues} p
    join lateral (
      select max(ch.updated_at) as last_child_at,
             bool_and(ch.status in ('done', 'cancelled')) as all_closed
      from ${issues} ch
      where ch.company_id = p.company_id and ch.parent_id = p.id
      having count(*) > 0
    ) c on c.all_closed
    where p.status not in ('done', 'cancelled', 'backlog')
      and p.assignee_agent_id is not null
      and p.hidden_at is null
      and c.last_child_at <= now() - (${minAgeMs}::int * interval '1 millisecond')
      ${options.companyId ? sql`and p.company_id = ${options.companyId}` : sql``}
      and not exists (
        select 1 from ${heartbeatRuns} r
        where r.company_id = p.company_id
          and r.context_snapshot->>'issueId' = p.id::text
          and r.created_at >= c.last_child_at)
      and not exists (
        select 1 from ${agentWakeupRequests} w
        where w.company_id = p.company_id
          and w.payload->>'issueId' = p.id::text
          and w.requested_at >= c.last_child_at)
    order by c.last_child_at asc
    limit ${limit}
  `);
  let woken = 0;
  for (const row of rows as unknown as Array<{ id: string; assignee_agent_id: string; last_child_at: Date | string }>) {
    try {
      const parent = await deps.issues.getWakeableParentAfterChildCompletion(row.id);
      if (!parent) continue;
      const lastChildAt = new Date(row.last_child_at).getTime();
      await deps.enqueueWakeup(parent.assigneeAgentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_children_completed",
        payload: {
          issueId: parent.id,
          childIssueIds: parent.childIssueIds,
          childIssueSummaries: parent.childIssueSummaries,
          onboardingCompletion: parent.onboardingCompletion,
          childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
        },
        requestedByActorType: "system",
        requestedByActorId: "children_completed_reconciler",
        idempotencyKey: `children-completed:${parent.id}:${lastChildAt}`,
        contextSnapshot: {
          issueId: parent.id,
          taskId: parent.id,
          wakeReason: "issue_children_completed",
          source: "issue.children_completed",
          childIssueIds: parent.childIssueIds,
          childIssueSummaries: parent.childIssueSummaries,
          onboardingCompletion: parent.onboardingCompletion,
          childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
        },
      });
      woken += 1;
    } catch (err) {
      logger.warn({ err, parentIssueId: row.id }, "children-completed reconciler failed for a parent");
    }
  }
  return woken;
}
