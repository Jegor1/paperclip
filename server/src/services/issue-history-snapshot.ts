import { and, asc, eq, gt, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { issues, projects, type Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";

const OPEN_STATUSES = ["todo", "in_progress", "blocked"] as const;
const MAX_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_TRANSITIONS = 50;

export interface IssueHistorySnapshotItem {
  issueId: string;
  identifier: string | null;
  projectId: string | null;
  createdAt: string;
  statusAtFrom: string | null;
  statusAtTo: string | null;
  transitions: Array<{ at: string; from: string | null; to: string | null }>;
  transitionsTruncated: boolean;
  lastProgressAt: string | null;
  lastProgressKind: "comment" | "activity" | null;
}

/** Read only authorized tasks. Event work starts after the page boundary. */
export function issueHistorySnapshotService(db: Db) {
  return {
    snapshot: async (input: {
      companyId: string; from: Date; to: Date; projectId?: string; after?: string;
      issueReadCondition: SQL<boolean>; projectReadCondition: SQL<boolean>;
    }) => {
      const { companyId, from, to } = input;
      if (!(from < to)) throw badRequest("`from` must be before `to`");
      if (to.getTime() - from.getTime() > MAX_WINDOW_MS) throw badRequest("Window longer than 14 days");
      const fromIso = from.toISOString();
      const toIso = to.toISOString();
      return db.transaction(async (tx) => {
        // Also bounds an ACL scan through a large set of unreadable tasks.
        await tx.execute(sql`set local statement_timeout = '3000ms'`);
        const page = await tx.select({
          id: issues.id, identifier: issues.identifier, projectId: issues.projectId,
          createdAt: issues.createdAt,
        }).from(issues).leftJoin(projects, and(
          eq(projects.id, issues.projectId), eq(projects.companyId, issues.companyId),
        )).where(and(
          eq(issues.companyId, companyId), lte(issues.createdAt, to),
          input.projectId ? eq(issues.projectId, input.projectId) : undefined,
          input.after ? gt(issues.id, input.after) : undefined,
          input.issueReadCondition,
          or(isNull(issues.projectId), input.projectReadCondition),
        )).orderBy(asc(issues.id)).limit(PAGE_SIZE + 1);
        const truncated = page.length > PAGE_SIZE;
        const selected = page.slice(0, PAGE_SIZE);
        if (selected.length === 0) return { from: fromIso, to: toIso,
          openStatuses: [...OPEN_STATUSES], truncated: false, nextCursor: null,
          historyComplete: true, items: [] as IssueHistorySnapshotItem[] };
        const ids = sql.join(selected.map((row) => sql`${row.id}::uuid`), sql`, `);
        const result = await tx.execute(sql`
          select i.id, before_event.details->>'status' as before_status,
            first_change.prev_status as first_prev_status,
            last_event.details->>'status' as last_status,
            changes.transitions, changes.transition_count,
            last_comment.created_at as last_comment_at,
            last_activity.created_at as last_activity_at
          from issues i
          left join lateral (
            select a.details from activity_log a
            where a.company_id = ${companyId}::uuid and a.entity_type = 'issue'
              and a.entity_id = i.id::text and a.created_at <= ${fromIso}::timestamptz
              and a.details->>'status' is not null
              and (a.details->'_previous'->>'status' is not null or a.action = 'issue.created')
            order by a.created_at desc, a.id desc limit 1
          ) before_event on true
          left join lateral (
            select a.details->'_previous'->>'status' as prev_status from activity_log a
            where a.company_id = ${companyId}::uuid and a.entity_type = 'issue'
              and a.entity_id = i.id::text and a.created_at > ${fromIso}::timestamptz
              and a.created_at <= ${toIso}::timestamptz and a.details->>'status' is not null
              and (a.details->'_previous'->>'status' is not null or a.action = 'issue.created')
            order by a.created_at, a.id limit 1
          ) first_change on true
          left join lateral (
            select a.details from activity_log a
            where a.company_id = ${companyId}::uuid and a.entity_type = 'issue'
              and a.entity_id = i.id::text and a.created_at <= ${toIso}::timestamptz
              and a.details->>'status' is not null
              and (a.details->'_previous'->>'status' is not null or a.action = 'issue.created')
            order by a.created_at desc, a.id desc limit 1
          ) last_event on true
          left join lateral (
            select jsonb_agg(jsonb_build_object('at', c.created_at, 'from', c.prev_status,
              'to', c.new_status) order by c.created_at, c.id) as transitions,
              count(*)::int as transition_count
            from (
              select a.id, a.created_at, a.details->'_previous'->>'status' as prev_status,
                a.details->>'status' as new_status from activity_log a
              where a.company_id = ${companyId}::uuid and a.entity_type = 'issue'
                and a.entity_id = i.id::text and a.created_at > ${fromIso}::timestamptz
                and a.created_at <= ${toIso}::timestamptz and a.details->>'status' is not null
                and (a.details->'_previous'->>'status' is not null or a.action = 'issue.created')
              order by a.created_at, a.id limit ${MAX_TRANSITIONS + 1}
            ) c
          ) changes on true
          left join lateral (
            select ic.created_at from issue_comments ic
            where ic.company_id = ${companyId}::uuid and ic.issue_id = i.id
              and ic.created_at > ${fromIso}::timestamptz and ic.created_at <= ${toIso}::timestamptz
            order by ic.created_at desc limit 1
          ) last_comment on true
          left join lateral (
            select a.created_at from activity_log a
            where a.company_id = ${companyId}::uuid and a.entity_type = 'issue'
              and a.entity_id = i.id::text and a.created_at > ${fromIso}::timestamptz
              and a.created_at <= ${toIso}::timestamptz
            order by a.created_at desc limit 1
          ) last_activity on true
          where i.company_id = ${companyId}::uuid and i.id in (${ids})
        `);
        const rows = (result as unknown as { rows?: any[] }).rows ?? (result as unknown as any[]);
        const byId = new Map<string, any>(rows.map((row: any) => [row.id, row]));
        const items: IssueHistorySnapshotItem[] = selected.map((task) => {
          const row = byId.get(task.id)!;
          const commentAt = row.last_comment_at ? new Date(row.last_comment_at) : null;
          const activityAt = row.last_activity_at ? new Date(row.last_activity_at) : null;
          const useComment = commentAt && (!activityAt || commentAt >= activityAt);
          const last = useComment ? commentAt : activityAt;
          return {
            issueId: task.id, identifier: task.identifier, projectId: task.projectId,
            createdAt: task.createdAt.toISOString(),
            statusAtFrom: task.createdAt > from ? null : row.before_status ?? row.first_prev_status ?? null,
            statusAtTo: row.last_status ?? row.first_prev_status ?? null,
            transitions: (row.transitions ?? []).slice(0, MAX_TRANSITIONS),
            transitionsTruncated: Number(row.transition_count) > MAX_TRANSITIONS,
            lastProgressAt: last ? last.toISOString() : null,
            lastProgressKind: last ? (useComment ? "comment" : "activity") : null,
          };
        });
        const historyComplete = !truncated && items.every((item) =>
          !item.transitionsTruncated && item.statusAtTo !== null
          && (item.statusAtFrom !== null || item.createdAt > fromIso));
        return { from: fromIso, to: toIso, openStatuses: [...OPEN_STATUSES], truncated,
          nextCursor: truncated ? selected[selected.length - 1]!.id : null, historyComplete, items };
      });
    },
  };
}
