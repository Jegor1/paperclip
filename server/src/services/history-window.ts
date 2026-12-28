import { and, asc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  agentConfigRevisions,
  issueComments,
  issues,
  issueWorkProducts,
  routineRevisions,
  routineRuns,
  routines,
  type Db,
} from "@paperclipai/db";
import { visibleIssueCondition } from "./issue-visibility.js";

const OPEN_STATUSES = ["todo", "in_progress", "blocked"];

type HistoryRow = {
  id: string;
  identifier: string | null;
  project_id: string | null;
  assignee_agent_id: string | null;
  created_at: Date;
  status_at_from: string | null;
  status_at_to: string;
};

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && "rows" in result) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function heartbeatEnabled(snapshot: Record<string, unknown> | null): boolean | null {
  const runtime = snapshot?.runtimeConfig;
  if (!runtime || typeof runtime !== "object" || Array.isArray(runtime)) return null;
  const heartbeat = (runtime as Record<string, unknown>).heartbeat;
  if (!heartbeat || typeof heartbeat !== "object" || Array.isArray(heartbeat)) return null;
  const value = (heartbeat as Record<string, unknown>).enabled;
  return typeof value === "boolean" ? value : null;
}

/** Historical, read-only projection. All timestamp intervals are [from, to). */
export function historyWindowService(db: Db) {
  return {
    read: async (input: {
      companyId: string;
      from: Date;
      to: Date;
      limit: number;
      cursor?: string;
      projectId?: string;
      agentId?: string;
      routineId?: string;
      issueReadCondition: SQL<boolean>;
    }) => {
      const { companyId, from, to } = input;
      const fromIso = from.toISOString();
      const toIso = to.toISOString();
      const cursorCondition = input.cursor ? sql`and ${issues.id} > ${input.cursor}::uuid` : sql``;
      const projectCondition = input.projectId ? sql`and ${issues.projectId} = ${input.projectId}::uuid` : sql``;

      // The first transition after an edge carries the state immediately before
      // that transition. This reconstructs the past even when today's status
      // changed after the requested window.
      const result = await db.execute(sql`
        select ${issues.id} as id, ${issues.identifier} as identifier,
          ${issues.projectId} as project_id, ${issues.assigneeAgentId} as assignee_agent_id,
          ${issues.createdAt} as created_at,
          case when ${issues.createdAt} < ${fromIso}::timestamptz
            then coalesce(edge_from.previous_status, ${issues.status}) else null end as status_at_from,
          coalesce(edge_to.previous_status, ${issues.status}) as status_at_to
        from ${issues}
        left join lateral (
          select a.details->'_previous'->>'status' as previous_status
          from ${activityLog} a
          where a.company_id = ${companyId}::uuid and a.entity_type = 'issue'
            and a.entity_id = ${issues.id}::text and a.action = 'issue.updated'
            and a.details->'_previous'->>'status' is not null
            and a.created_at >= ${fromIso}::timestamptz
          order by a.created_at, a.id limit 1
        ) edge_from on true
        left join lateral (
          select a.details->'_previous'->>'status' as previous_status
          from ${activityLog} a
          where a.company_id = ${companyId}::uuid and a.entity_type = 'issue'
            and a.entity_id = ${issues.id}::text and a.action = 'issue.updated'
            and a.details->'_previous'->>'status' is not null
            and a.created_at >= ${toIso}::timestamptz
          order by a.created_at, a.id limit 1
        ) edge_to on true
        where ${issues.companyId} = ${companyId}::uuid
          and ${visibleIssueCondition()} and ${input.issueReadCondition}
          and ${issues.createdAt} < ${toIso}::timestamptz
          ${cursorCondition} ${projectCondition}
          and (
            (case when ${issues.createdAt} < ${fromIso}::timestamptz
              then coalesce(edge_from.previous_status, ${issues.status}) else null end) in ('todo','in_progress','blocked')
            or coalesce(edge_to.previous_status, ${issues.status}) in ('todo','in_progress','blocked')
            or exists (
              select 1 from ${activityLog} a
              where a.company_id = ${companyId}::uuid and a.entity_type = 'issue'
                and a.entity_id = ${issues.id}::text and a.action = 'issue.updated'
                and a.created_at >= ${fromIso}::timestamptz and a.created_at < ${toIso}::timestamptz
                and (a.details->'_previous'->>'status' in ('todo','in_progress','blocked')
                  or a.details->>'status' in ('todo','in_progress','blocked'))
            )
          )
        order by ${issues.id} limit ${input.limit + 1}
      `);
      const rawRows = rowsOf<HistoryRow>(result);
      const page = rawRows.slice(0, input.limit);
      const nextCursor = rawRows.length > input.limit ? page.at(-1)?.id ?? null : null;
      const issueIds = page.map((row) => row.id);

      const transitions = issueIds.length ? await db.select({
        issueId: activityLog.entityId,
        id: activityLog.id,
        agentId: activityLog.agentId,
        at: activityLog.createdAt,
        before: sql<string | null>`${activityLog.details}->'_previous'->>'status'`,
        after: sql<string | null>`${activityLog.details}->>'status'`,
      }).from(activityLog).where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.action, "issue.updated"),
        inArray(activityLog.entityId, issueIds),
        gte(activityLog.createdAt, from), lt(activityLog.createdAt, to),
        sql`${activityLog.details}->'_previous'->>'status' is not null`,
        sql`${activityLog.details}->>'status' is not null`,
        sql`${activityLog.details}->'_previous'->>'status' <> ${activityLog.details}->>'status'`,
      )).orderBy(asc(activityLog.createdAt), asc(activityLog.id)) : [];
      const transitionsByIssue = new Map<string, Array<{ id: string; at: string; from: string | null; to: string | null }>>();
      for (const event of transitions) {
        const values = transitionsByIssue.get(event.issueId) ?? [];
        values.push({ id: event.id, at: event.at.toISOString(), from: event.before, to: event.after });
        transitionsByIssue.set(event.issueId, values);
      }

      type ProgressRow = { issue_id: string; source_id: string; at: Date; source: string; url: string | null; agent_id: string | null };
      const progress = issueIds.length ? rowsOf<ProgressRow>(await db.execute(sql`
        select distinct on (p.issue_id) p.issue_id, p.source_id, p.at, p.source, p.url, p.agent_id
        from (
          select ${issueComments.issueId} as issue_id, ${issueComments.id}::text as source_id,
            ${issueComments.createdAt} as at, 'agent_comment'::text as source, null::text as url,
            coalesce(${issueComments.authorAgentId}, ${issueComments.derivedAuthorAgentId}) as agent_id
          from ${issueComments}
          where ${issueComments.companyId} = ${companyId}::uuid
            and ${inArray(issueComments.issueId, issueIds)}
            and (${issueComments.authorType} = 'agent' or ${issueComments.authorAgentId} is not null
              or ${issueComments.derivedAuthorAgentId} is not null)
            and ${issueComments.origin} = 'comment' and ${issueComments.deletedAt} is null
            and ${issueComments.createdAt} >= ${fromIso}::timestamptz
            and ${issueComments.createdAt} < ${toIso}::timestamptz
          union all
          select ${issueWorkProducts.issueId}, ${issueWorkProducts.id}::text,
            ${issueWorkProducts.createdAt}, ${issueWorkProducts.type}, ${issueWorkProducts.url}, null::uuid
          from ${issueWorkProducts}
          where ${issueWorkProducts.companyId} = ${companyId}::uuid
            and ${inArray(issueWorkProducts.issueId, issueIds)}
            and ${issueWorkProducts.type} in ('commit', 'pull_request')
            and ${issueWorkProducts.createdAt} >= ${fromIso}::timestamptz
            and ${issueWorkProducts.createdAt} < ${toIso}::timestamptz
        ) p order by p.issue_id, p.at desc, p.source_id desc
      `)) : [];
      const progressByIssue = new Map(progress.map((entry) => [entry.issue_id, {
        source: entry.source,
        sourceId: entry.source_id,
        at: new Date(entry.at).toISOString(),
        url: entry.url,
        agentId: entry.agent_id,
      }]));

      const agentIds = [...new Set([
        ...page.map((row) => row.assignee_agent_id).filter((id): id is string => Boolean(id)),
        ...transitions.map((event) => event.agentId).filter((id): id is string => Boolean(id)),
        ...progress.map((entry) => entry.agent_id).filter((id): id is string => Boolean(id)),
        ...(input.agentId ? [input.agentId] : []),
      ])];
      const beforeAgentRevisions = agentIds.length ? await db.selectDistinctOn([agentConfigRevisions.agentId], {
        id: agentConfigRevisions.id, agentId: agentConfigRevisions.agentId,
        after: agentConfigRevisions.afterConfig,
      }).from(agentConfigRevisions).where(and(
        eq(agentConfigRevisions.companyId, companyId),
        inArray(agentConfigRevisions.agentId, agentIds),
        lt(agentConfigRevisions.createdAt, from),
      )).orderBy(agentConfigRevisions.agentId, sql`${agentConfigRevisions.createdAt} desc`, sql`${agentConfigRevisions.id} desc`) : [];
      const nextAgentRevisions = agentIds.length ? await db.selectDistinctOn([agentConfigRevisions.agentId], {
        id: agentConfigRevisions.id, agentId: agentConfigRevisions.agentId,
        before: agentConfigRevisions.beforeConfig,
      }).from(agentConfigRevisions).where(and(
        eq(agentConfigRevisions.companyId, companyId),
        inArray(agentConfigRevisions.agentId, agentIds),
        gte(agentConfigRevisions.createdAt, from),
      )).orderBy(agentConfigRevisions.agentId, asc(agentConfigRevisions.createdAt), asc(agentConfigRevisions.id)) : [];
      const beforeAgentById = new Map(beforeAgentRevisions.map((revision) => [revision.agentId, revision]));
      const nextAgentById = new Map(nextAgentRevisions.map((revision) => [revision.agentId, revision]));
      const heartbeatAtFrom = agentIds.map((agentId) => {
        const previous = beforeAgentById.get(agentId);
        const next = nextAgentById.get(agentId);
        return {
          agentId, at: fromIso,
          enabled: previous ? heartbeatEnabled(previous.after) : next ? heartbeatEnabled(next.before) : null,
          sourceRevisionId: previous?.id ?? next?.id ?? null,
        };
      });
      const revisions = agentIds.length ? await db.select({
        id: agentConfigRevisions.id,
        agentId: agentConfigRevisions.agentId,
        at: agentConfigRevisions.createdAt,
        before: agentConfigRevisions.beforeConfig,
        after: agentConfigRevisions.afterConfig,
      }).from(agentConfigRevisions).where(and(
        eq(agentConfigRevisions.companyId, companyId),
        inArray(agentConfigRevisions.agentId, agentIds),
        gte(agentConfigRevisions.createdAt, from), lt(agentConfigRevisions.createdAt, to),
      )).orderBy(asc(agentConfigRevisions.createdAt), asc(agentConfigRevisions.id)) : [];
      const heartbeatChanges = revisions.flatMap((revision) => {
        const before = heartbeatEnabled(revision.before);
        const after = heartbeatEnabled(revision.after);
        return before === after ? [] : [{
          id: revision.id, agentId: revision.agentId, at: revision.at.toISOString(),
          from: before, to: after, source: "agent_config_revision",
        }];
      });

      const selectedRoutines = await db.select({ id: routines.id }).from(routines).where(and(
        eq(routines.companyId, companyId),
        input.routineId ? eq(routines.id, input.routineId) : sql`lower(${routines.title}) like '%giro sbloccatore%'`,
      ));
      const routineIds = selectedRoutines.map((routine) => routine.id);
      const routineHistory = routineIds.length ? await db.select({
        id: routineRuns.id,
        routineId: routineRuns.routineId,
        triggerId: routineRuns.triggerId,
        source: routineRuns.source,
        at: routineRuns.triggeredAt,
      }).from(routineRuns).where(and(
        eq(routineRuns.companyId, companyId),
        inArray(routineRuns.routineId, routineIds),
        gte(routineRuns.triggeredAt, from), lt(routineRuns.triggeredAt, to),
      )).orderBy(asc(routineRuns.triggeredAt), asc(routineRuns.id)) : [];

      const beforeRevisions = routineIds.length ? await db.selectDistinctOn([routineRevisions.routineId], {
        id: routineRevisions.id, routineId: routineRevisions.routineId,
        at: routineRevisions.createdAt, snapshot: routineRevisions.snapshot,
      }).from(routineRevisions).where(and(
        eq(routineRevisions.companyId, companyId),
        inArray(routineRevisions.routineId, routineIds),
        lt(routineRevisions.createdAt, from),
      )).orderBy(routineRevisions.routineId, sql`${routineRevisions.createdAt} desc`, sql`${routineRevisions.id} desc`) : [];
      const windowRevisions = routineIds.length ? await db.select({
        id: routineRevisions.id, routineId: routineRevisions.routineId,
        at: routineRevisions.createdAt, snapshot: routineRevisions.snapshot,
      }).from(routineRevisions).where(and(
        eq(routineRevisions.companyId, companyId),
        inArray(routineRevisions.routineId, routineIds),
        gte(routineRevisions.createdAt, from), lt(routineRevisions.createdAt, to),
      )).orderBy(asc(routineRevisions.createdAt), asc(routineRevisions.id)) : [];
      const lastTriggerState = new Map<string, Map<string, { enabled: boolean; kind: string }>>();
      for (const revision of beforeRevisions) {
        lastTriggerState.set(revision.routineId, new Map(revision.snapshot.triggers.map((trigger) => [
          trigger.id, { enabled: trigger.enabled, kind: trigger.kind },
        ])));
      }
      const triggerChanges: Array<{
        revisionId: string; routineId: string; triggerId: string; kind: string;
        at: string; from: boolean | null; to: boolean | null; source: "routine_revision";
      }> = [];
      const triggersAtFrom = beforeRevisions.flatMap((revision) => revision.snapshot.triggers.map((trigger) => ({
        routineId: revision.routineId, triggerId: trigger.id, kind: trigger.kind,
        at: fromIso, enabled: trigger.enabled, sourceRevisionId: revision.id,
      })));
      for (const revision of windowRevisions) {
        const previous = lastTriggerState.get(revision.routineId) ?? new Map();
        const next = new Map(revision.snapshot.triggers.map((trigger) => [
          trigger.id, { enabled: trigger.enabled, kind: trigger.kind },
        ]));
        for (const triggerId of new Set([...previous.keys(), ...next.keys()])) {
          const before = previous.get(triggerId);
          const after = next.get(triggerId);
          if (before?.enabled === after?.enabled) continue;
          triggerChanges.push({
            revisionId: revision.id, routineId: revision.routineId, triggerId,
            kind: after?.kind ?? before?.kind ?? "unknown",
            at: revision.at.toISOString(),
            from: before?.enabled ?? null, to: after?.enabled ?? null,
            source: "routine_revision",
          });
        }
        lastTriggerState.set(revision.routineId, next);
      }

      return {
        from: fromIso, to: toIso, openStatuses: OPEN_STATUSES,
        items: page.map((row) => ({
          issueId: row.id,
          identifier: row.identifier,
          projectId: row.project_id,
          assigneeAgentId: row.assignee_agent_id,
          createdAt: new Date(row.created_at).toISOString(),
          statusAtFrom: row.status_at_from,
          statusAtFromAt: fromIso,
          statusAtTo: row.status_at_to,
          statusAtToAt: toIso,
          transitions: transitionsByIssue.get(row.id) ?? [],
          lastProgress: progressByIssue.get(row.id) ?? null,
        })),
        nextCursor,
        heartbeatChanges,
        heartbeatAtFrom,
        triggerChanges,
        triggersAtFrom,
        routineRuns: routineHistory.map((run) => ({
          id: run.id, routineId: run.routineId, triggerId: run.triggerId,
          source: run.source, at: run.at.toISOString(),
        })),
        coverage: {
          heartbeat: "Only persisted agent configuration revisions can establish past enabled changes; earlier or unrecorded changes are unknown.",
          routine: "Trigger changes come from retained routine revisions and firings from retained routine_runs. Deleted routines lose both; missing rows do not prove a trigger did not fire.",
          progress: "Only retained agent comments and commit/pull_request work products created in the window count as verifiable progress.",
        },
      };
    },
  };
}
