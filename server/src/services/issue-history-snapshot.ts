import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";

const OPEN_STATUSES = ["todo", "in_progress", "blocked"] as const;
const MAX_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_ISSUES = 2000;

export interface IssueHistorySnapshotItem {
  issueId: string;
  identifier: string | null;
  title: string;
  createdAt: string;
  projectId: string | null;
  assigneeAgentId: string | null;
  statusAtFrom: string | null;
  statusAtTo: string | null;
  transitions: Array<{ at: string; from: string | null; to: string | null; actorType: string }>;
  lastProgressAt: string | null;
  lastProgressKind: "comment" | "activity" | null;
  lastProgressAction: string | null;
}

/**
 * Narrow historical read for the night measurement: status at the window edges,
 * status transitions inside the window and last progress timestamp, rebuilt
 * from activity_log `_previous.status` and issue_comments. It never returns
 * actor attribution beyond actorType, run ids, comment bodies or details.
 */
export function issueHistorySnapshotService(db: Db) {
  return {
    snapshot: async (input: { companyId: string; from: Date; to: Date; projectId?: string }) => {
      const { companyId, from, to } = input;
      if (!(from < to)) throw badRequest("`from` must be before `to`");
      if (to.getTime() - from.getTime() > MAX_WINDOW_MS) throw badRequest("Window longer than 14 days");
      const fromIso = from.toISOString();
      const toIso = to.toISOString();
      const projectFilter = input.projectId ? sql`and i.project_id = ${input.projectId}::uuid` : sql``;

      const result = await db.execute(sql`
        with scoped as (
          select i.id, i.identifier, i.title, i.project_id, i.assignee_agent_id, i.created_at
          from issues i
          where i.company_id = ${companyId}::uuid and i.created_at <= ${toIso}::timestamptz ${projectFilter}
        ),
        changes as (
          select a.entity_id::uuid as issue_id, a.created_at,
                 a.details->'_previous'->>'status' as prev_status,
                 a.details->>'status' as new_status, a.actor_type
          from activity_log a
          where a.company_id = ${companyId}::uuid and a.entity_type = 'issue'
            and a.details->>'status' is not null
            and (a.details->'_previous'->>'status' is not null or a.action = 'issue.created')
            and a.created_at > ${fromIso}::timestamptz
        ),
        status_at as (
          select s.id,
            case when s.created_at > ${fromIso}::timestamptz then null else coalesce(
              (select c.prev_status from changes c where c.issue_id = s.id order by c.created_at asc limit 1),
              (select a.details->>'status' from activity_log a
               where a.company_id = ${companyId}::uuid and a.entity_type = 'issue' and a.entity_id = s.id::text
                 and a.created_at <= ${fromIso}::timestamptz and a.details->>'status' is not null
                 and (a.details->'_previous'->>'status' is not null or a.action = 'issue.created')
               order by a.created_at desc, a.id desc limit 1)) end as status_from,
            coalesce(
              (select c.prev_status from changes c where c.issue_id = s.id and c.created_at > ${toIso}::timestamptz order by c.created_at asc limit 1),
              (select c.new_status from changes c where c.issue_id = s.id and c.created_at <= ${toIso}::timestamptz order by c.created_at desc limit 1),
              (select a.details->>'status' from activity_log a
               where a.company_id = ${companyId}::uuid and a.entity_type = 'issue' and a.entity_id = s.id::text
                 and a.created_at <= ${fromIso}::timestamptz and a.details->>'status' is not null
                 and (a.details->'_previous'->>'status' is not null or a.action = 'issue.created')
               order by a.created_at desc, a.id desc limit 1)) as status_to
          from scoped s
        )
        select s.id, s.identifier, s.title, s.created_at, s.project_id, s.assignee_agent_id,
          st.status_from, st.status_to,
          coalesce((select jsonb_agg(jsonb_build_object('at', c.created_at, 'from', c.prev_status, 'to', c.new_status, 'actorType', c.actor_type) order by c.created_at)
                    from changes c where c.issue_id = s.id and c.created_at <= ${toIso}::timestamptz), '[]'::jsonb) as transitions,
          (select x.at from (
             select max(ic.created_at) as at from issue_comments ic where ic.issue_id = s.id and ic.created_at <= ${toIso}::timestamptz) x) as last_comment_at,
          (select a.created_at from activity_log a where a.company_id = ${companyId}::uuid and a.entity_type = 'issue' and a.entity_id = s.id::text
             and a.created_at <= ${toIso}::timestamptz order by a.created_at desc limit 1) as last_activity_at,
          (select a.action from activity_log a where a.company_id = ${companyId}::uuid and a.entity_type = 'issue' and a.entity_id = s.id::text
             and a.created_at <= ${toIso}::timestamptz order by a.created_at desc limit 1) as last_activity_action
        from scoped s join status_at st on st.id = s.id
        where st.status_from in ('todo','in_progress','blocked') or st.status_to in ('todo','in_progress','blocked')
          or (st.status_from is null and s.created_at <= ${fromIso}::timestamptz) or st.status_to is null
        order by case when st.status_from in ('todo','in_progress','blocked')
                       or st.status_to in ('todo','in_progress','blocked') then 0 else 1 end, s.identifier
        limit ${MAX_ISSUES}
      `);
      const rows = (result as unknown as { rows?: any[] }).rows ?? (result as unknown as any[]);
      const items: IssueHistorySnapshotItem[] = rows.map((r: any) => {
        const commentAt = r.last_comment_at ? new Date(r.last_comment_at) : null;
        const activityAt = r.last_activity_at ? new Date(r.last_activity_at) : null;
        const useComment = commentAt && (!activityAt || commentAt >= activityAt);
        const last = useComment ? commentAt : activityAt;
        return {
          issueId: r.id,
          identifier: r.identifier,
          title: r.title,
          createdAt: new Date(r.created_at).toISOString(),
          projectId: r.project_id,
          assigneeAgentId: r.assignee_agent_id,
          statusAtFrom: r.status_from,
          statusAtTo: r.status_to,
          transitions: r.transitions,
          lastProgressAt: last ? last.toISOString() : null,
          lastProgressKind: last ? (useComment ? "comment" : "activity") : null,
          lastProgressAction: last && !useComment ? r.last_activity_action : null,
        };
      });
      const truncated = items.length >= MAX_ISSUES;
      const historyComplete = !truncated && items.every((item) =>
        item.statusAtTo !== null && (item.statusAtFrom !== null || item.createdAt > fromIso));
      return { from: fromIso, to: toIso, openStatuses: [...OPEN_STATUSES], truncated, historyComplete, items };
    },
  };
}
