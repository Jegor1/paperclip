import { and, eq, gte, isNotNull, isNull, like, lte, ne, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns, issueComments, issues, issueThreadInteractions } from "@paperclipai/db";

// AGE-9189: una domanda (interazione pending) con interlocutore agente, aperta da più di 3 giorni, dopo
// almeno un giro dell'interlocutore senza risposta, passa al suo manager (revisore di riserva). Se anche il
// manager non risponde per altri 3 giorni sale al manager del manager (Direzione), poi si ferma.
// Esclusi: interlocutore umano (addresseeUserId) e richieste per-jegor. Idempotente: ogni livello lascia un
// commento col marcatore «(interazione <id>)», e il numero di marcatori è il livello raggiunto.
export const STALE_INTERACTION_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
export const STALE_INTERACTION_MAX_LEVEL = 2;
const BATCH_LIMIT = 100;
const MAX_PAGES = 20;

export const STALE_ESCALATION_TEXT = [
  "Domanda passata al revisore di riserva dopo 3 giorni senza risposta",
  "Domanda passata alla Direzione dopo altri 3 giorni senza risposta",
];

export type StaleInteractionWakeInput = {
  issueId: string;
  interactionId: string;
  interactionKind: string;
  agentId: string;
  idempotencyKey: string;
  level: 1 | 2;
};

export function staleEscalationMarker(interactionId: string) {
  return `(interazione ${interactionId})`;
}

/** Puro: decide se una domanda va passata al livello successivo. */
export function shouldEscalate(input: {
  now: Date;
  openedAt: Date;
  level: number;
  lastEscalationAt: Date | null;
  addresseeHadRunSinceReference: boolean;
}) {
  if (input.level >= STALE_INTERACTION_MAX_LEVEL) return false;
  const reference = input.level === 0 ? input.openedAt : input.lastEscalationAt ?? input.openedAt;
  if (input.now.getTime() - reference.getTime() < STALE_INTERACTION_AFTER_MS) return false;
  return input.addresseeHadRunSinceReference;
}

export async function reconcileStaleInteractions(
  db: Db,
  wakeup: (input: StaleInteractionWakeInput) => Promise<unknown>,
  now = new Date(),
) {
  const result = { checked: 0, escalated: 0, skipped: 0, failed: 0 };
  const cutoff = new Date(now.getTime() - STALE_INTERACTION_AFTER_MS);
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
        isNull(issueThreadInteractions.addresseeUserId),
        notInArray(issues.status, ["done", "cancelled"]),
        lte(issueThreadInteractions.createdAt, cutoff),
      ))
      .orderBy(issueThreadInteractions.createdAt)
      .limit(BATCH_LIMIT)
      .offset(page * BATCH_LIMIT);

    for (const row of candidates) {
      result.checked += 1;
      const agentId = row.addresseeAgentId;
      if (!agentId) continue;
      try {
        const marker = staleEscalationMarker(row.id);
        const done = await db
          .select({ createdAt: issueComments.createdAt })
          .from(issueComments)
          .where(and(
            eq(issueComments.issueId, row.issueId),
            isNull(issueComments.authorAgentId),
            isNull(issueComments.authorUserId),
            isNull(issueComments.deletedAt),
            like(issueComments.body, `%${marker}%`),
          ))
          .orderBy(issueComments.createdAt);
        const level = done.length;
        const lastEscalationAt = done.length > 0 ? done[done.length - 1]!.createdAt : null;
        if (level >= STALE_INTERACTION_MAX_LEVEL) { result.skipped += 1; continue; }
        const reference = lastEscalationAt ?? row.createdAt;
        if (reference.getTime() > cutoff.getTime()) { result.skipped += 1; continue; }

        const runSince = await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.agentId, agentId),
            gte(heartbeatRuns.createdAt, reference),
            ne(heartbeatRuns.status, "cancelled"),
            isNotNull(heartbeatRuns.startedAt),
          ))
          .limit(1);
        if (!shouldEscalate({ now, openedAt: row.createdAt, level, lastEscalationAt, addresseeHadRunSinceReference: runSince.length > 0 })) {
          result.skipped += 1;
          continue;
        }

        let target = await db
          .select({ id: agents.reportsTo })
          .from(agents)
          .where(and(eq(agents.id, agentId), isNotNull(agents.reportsTo)))
          .then((rows) => rows[0]?.id ?? null);
        // Senza manager la domanda sale alla Direzione (agente con ruolo ceo della stessa azienda).
        if (!target) {
          target = await db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.companyId, row.companyId), eq(agents.role, "ceo"), ne(agents.id, agentId)))
            .limit(1)
            .then((rows) => rows[0]?.id ?? null);
        }
        if (!target || target === agentId) { result.skipped += 1; continue; }

        const updated = await db
          .update(issueThreadInteractions)
          .set({ addresseeAgentId: target })
          .where(and(
            eq(issueThreadInteractions.id, row.id),
            eq(issueThreadInteractions.status, "pending"),
            eq(issueThreadInteractions.addresseeAgentId, agentId),
          ))
          .returning({ id: issueThreadInteractions.id });
        if (updated.length === 0) { result.skipped += 1; continue; }
        await db
          .update(issues)
          .set({ stalledAt: now })
          .where(eq(issues.id, row.issueId));
        await db.insert(issueComments).values({
          companyId: row.companyId,
          issueId: row.issueId,
          authorType: "system",
          body: `${STALE_ESCALATION_TEXT[level]!} ${marker}`,
        });
        await wakeup({
          issueId: row.issueId,
          interactionId: row.id,
          interactionKind: row.kind,
          agentId: target,
          idempotencyKey: `interaction-stale-escalation:${row.id}:${level + 1}`,
          level: (level + 1) as 1 | 2,
        });
        result.escalated += 1;
      } catch {
        result.failed += 1;
      }
    }
    if (candidates.length < BATCH_LIMIT) break;
  }
  // Il task non è più stalled quando non ha più domande pendenti.
  try {
    await db
      .update(issues)
      .set({ stalledAt: null })
      .where(and(
        isNotNull(issues.stalledAt),
        sql`not exists (select 1 from issue_thread_interactions i where i.issue_id = ${issues.id} and i.status = 'pending')`,
      ))
  } catch {
    result.failed += 1;
  }
  return result;
}
