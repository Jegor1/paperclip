/** AGE-13317: run di un agente su un task senza che nessun altro lo abbia mosso dopo. */
import { and, eq, gt, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";

/** Versione dello stato del task al momento del risveglio, salvata nel contesto del run. */
export const WAKE_STATUS_VERSION_KEY = "wakeStatusVersion";

type Pair = { companyId: string; agentId: string; issueId: string; statusVersion: number };

/** Ultima volta che qualcun altro ha mosso il task: commento, documento o blocchi. */
async function lastProgressAt(db: Db, { companyId, issueId, agentId }: Pair): Promise<Date | null> {
  const [row] = [...await db.execute<{ at: string | Date | null }>(sql`
    select greatest(
      (select max(c.created_at) from issue_comments c where c.company_id = ${companyId} and c.issue_id = ${issueId}
        and c.author_type <> 'system' and c.author_agent_id is distinct from ${agentId}),
      (select max(d.created_at) from issue_documents i join document_revisions d on d.document_id = i.document_id
        where i.company_id = ${companyId} and i.issue_id = ${issueId} and d.created_by_agent_id is distinct from ${agentId}),
      (select max(r.created_at) from issue_relations r where r.company_id = ${companyId} and r.related_issue_id = ${issueId}
        and r.type = 'blocks'),
      (select max(greatest(b.completed_at, b.cancelled_at)) from issue_relations r join issues b on b.id = r.issue_id
        where r.company_id = ${companyId} and r.related_issue_id = ${issueId} and r.type = 'blocks'),
      (select max(a.created_at) from activity_log a where a.company_id = ${companyId} and a.entity_type = 'issue'
        and a.entity_id = ${issueId} and a.action = 'issue.blockers_updated')
    ) as at`)];
  return row?.at ? new Date(row.at) : null;
}

/**
 * Run avviati (o in coda) dopo `dayStart` e dopo l'ultimo progresso, nello
 * stesso stato del task. Legge il progresso solo se i run arrivano a `atLeast`.
 */
export async function runsWithoutProgress(db: Db, pair: Pair, dayStart: Date, atLeast: () => Promise<number> | number) {
  const { companyId, agentId, issueId, statusVersion } = pair;
  const runsSince = async (since: Date) => {
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), gt(heartbeatRuns.createdAt, since),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
      sql`(${heartbeatRuns.startedAt} is not null or ${heartbeatRuns.status} in ('queued', 'running'))`,
      // Un cambio di stato del task azzera il conto.
      sql`coalesce(${heartbeatRuns.contextSnapshot}->>${WAKE_STATUS_VERSION_KEY}, ${String(statusVersion)}) = ${String(statusVersion)}`,
    ));
    return row?.count ?? 0;
  };
  const inDay = await runsSince(dayStart);
  const none = { reached: false as const, runs: inDay, since: dayStart };
  if (inDay === 0) return none;
  const min = await atLeast();
  if (inDay < min) return none;
  const progressAt = await lastProgressAt(db, pair);
  if (!progressAt || progressAt <= dayStart) return { reached: true as const, runs: inDay, since: dayStart };
  const runs = await runsSince(progressAt);
  return { reached: runs >= min, runs, since: progressAt };
}
