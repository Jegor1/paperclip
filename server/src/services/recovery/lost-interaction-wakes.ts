import { and, desc, eq, gte, isNotNull, like, lte, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, agentWakeupRequests, heartbeatRuns, issues, issueThreadInteractions } from "@paperclipai/db";

// AGE-8328: un'interazione pendente su un task in_review è il "percorso di revisione" che tiene il task
// vivo. Se l'interlocutore non ha mai aperto un giro, il task resta fermo per sempre. Questa rete di
// sicurezza riaccoda il wake (max un tentativo ogni RETRY_INTERVAL_MS, MAX_RETRIES tentativi) e poi passa
// l'interazione al manager dell'interlocutore, che è il revisore di riserva.
export const LOST_INTERACTION_WAKE_GRACE_MS = 10 * 60 * 1000;
export const LOST_INTERACTION_WAKE_RETRY_INTERVAL_MS = 15 * 60 * 1000;
export const LOST_INTERACTION_WAKE_MAX_RETRIES = 3;
const BATCH_LIMIT = 100;
const MAX_PAGES = 20;

export type LostInteractionWakeInput = {
  issueId: string;
  interactionId: string;
  interactionKind: string;
  agentId: string;
  idempotencyKey: string;
  reason: "retry" | "fallback_reviewer";
};

export async function reconcileLostInteractionWakes(
  db: Db,
  wakeup: (input: LostInteractionWakeInput) => Promise<unknown>,
  now = new Date(),
) {
  const result = { checked: 0, retried: 0, reassigned: 0, skipped: 0, failed: 0, unresolved: 0 };
  for (let page = 0; page < MAX_PAGES; page += 1) {
  const candidates = await db
    .select({
      id: issueThreadInteractions.id,
      issueId: issueThreadInteractions.issueId,
      companyId: issueThreadInteractions.companyId,
      kind: issueThreadInteractions.kind,
      addresseeAgentId: issueThreadInteractions.addresseeAgentId,
      createdAt: issueThreadInteractions.createdAt,
    })
    .from(issueThreadInteractions)
    .innerJoin(issues, eq(issues.id, issueThreadInteractions.issueId))
    .where(and(
      eq(issueThreadInteractions.status, "pending"),
      isNotNull(issueThreadInteractions.addresseeAgentId),
      eq(issues.status, "in_review"),
      lte(issueThreadInteractions.createdAt, new Date(now.getTime() - LOST_INTERACTION_WAKE_GRACE_MS)),
    ))
    .orderBy(issueThreadInteractions.createdAt)
    .limit(BATCH_LIMIT)
    .offset(page * BATCH_LIMIT);

  for (const row of candidates) {
    result.checked += 1;
    const agentId = row.addresseeAgentId;
    if (!agentId) continue;
    try {
      // L'interlocutore ha un giro non annullato su questo task dopo la creazione dell'interazione?
      const runSince = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.agentId, agentId),
          gte(heartbeatRuns.createdAt, row.createdAt),
          ne(heartbeatRuns.status, "cancelled"),
          // Un giro solo accodato (mai partito) non conta: è proprio il caso da recuperare.
          isNotNull(heartbeatRuns.startedAt),
          sql`(${heartbeatRuns.contextSnapshot}->>'issueId' = ${row.issueId} or ${heartbeatRuns.contextSnapshot}->>'taskId' = ${row.issueId})`,
        ))
        .limit(1);
      if (runSince.length > 0) { result.skipped += 1; continue; }
      result.unresolved += 1;

      const prefix = `interaction-pending-retry:${row.id}:`;
      const attempts = await db
        .select({ createdAt: agentWakeupRequests.createdAt })
        .from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, agentId), like(agentWakeupRequests.idempotencyKey, `${prefix}%`)))
        .orderBy(desc(agentWakeupRequests.createdAt));
      const last = attempts[0]?.createdAt ?? null;
      if (last && now.getTime() - last.getTime() < LOST_INTERACTION_WAKE_RETRY_INTERVAL_MS) { result.skipped += 1; continue; }

      if (attempts.length < LOST_INTERACTION_WAKE_MAX_RETRIES) {
        await wakeup({
          issueId: row.issueId,
          interactionId: row.id,
          interactionKind: row.kind,
          agentId,
          idempotencyKey: `${prefix}${attempts.length + 1}`,
          reason: "retry",
        });
        result.retried += 1;
        continue;
      }

      // Tentativi esauriti: revisore di riserva = manager dell'interlocutore.
      const manager = await db
        .select({ id: agents.reportsTo })
        .from(agents)
        .where(and(eq(agents.id, agentId), isNotNull(agents.reportsTo)))
        .then((rows) => rows[0]?.id ?? null);
      if (!manager) { result.skipped += 1; continue; }
      await db
        .update(issueThreadInteractions)
        .set({ addresseeAgentId: manager })
        .where(and(eq(issueThreadInteractions.id, row.id), eq(issueThreadInteractions.status, "pending")));
      await wakeup({
        issueId: row.issueId,
        interactionId: row.id,
        interactionKind: row.kind,
        agentId: manager,
        idempotencyKey: `interaction-pending-fallback:${row.id}:${manager}`,
        reason: "fallback_reviewer",
      });
      result.reassigned += 1;
    } catch {
      result.failed += 1;
      result.unresolved += 1;
    }
  }
    if (candidates.length < BATCH_LIMIT) break;
  }
  return result;
}

// Scadenza reale: la prima interazione pendente su un task in_review (grace dopo la creazione). Serve solo al riavvio.
export async function earliestLostInteractionDeadline(db: Db, onlyAfter?: number): Promise<number | null> {
  const rows = await db
    .select({ createdAt: issueThreadInteractions.createdAt })
    .from(issueThreadInteractions)
    .innerJoin(issues, eq(issues.id, issueThreadInteractions.issueId))
    .where(and(
      eq(issueThreadInteractions.status, "pending"),
      isNotNull(issueThreadInteractions.addresseeAgentId),
      eq(issues.status, "in_review"),
      ...(onlyAfter === undefined ? [] : [sql`${issueThreadInteractions.createdAt} > ${new Date(onlyAfter - LOST_INTERACTION_WAKE_GRACE_MS)}`]),
    ))
    .orderBy(issueThreadInteractions.createdAt)
    .limit(1);
  return rows[0] ? rows[0].createdAt.getTime() + LOST_INTERACTION_WAKE_GRACE_MS : null;
}
