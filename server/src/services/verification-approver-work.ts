// Lavoro dell'approvatore di una richiesta di modifica della Verifica (AGE-6371).
//
// Prima la richiesta svegliava l'approvatore sul task del richiedente, senza dargli niente di suo, e ignorava gli
// errori: dal 27/11 32 richieste sono rimaste in attesa. Ora, per ogni richiesta pendente con approvatore indicato,
// l'approvatore riceve UN task suo (figlio del task originale, `originId` = id della richiesta) e viene svegliato su
// quel task, con task originale, richiesta, Verifica attuale, proposta e motivo nel contesto. L'esito del risveglio
// resta in `approvals.payload.risveglio`; un fallimento va nel registro attività e il giro del server lo ritenta.
// Ogni tentativo prima si riserva nella richiesta (stato «in_corso»): due percorsi in parallelo non svegliano due
// volte, e dopo «svegliato» un nuovo tentativo non fa niente.
// La decisione resta solo POST /api/issues/:id/verifica/richieste/:requestId/decisione.
import { and, asc, eq, sql } from "drizzle-orm";
import { approvals, issues, type Db } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import { VERIFICATION_APPROVAL_TYPE, type VerificationChangePayload } from "./issue-verification.js";
import { logger } from "../middleware/logger.js";

export const APPROVER_WORK_ORIGIN_KIND = "manual";
export const APPROVER_WAKE_REASON = "verification_change_requested";
/** tentativi di risveglio oltre i quali il giro del server smette (lo stato «fallito» resta visibile) */
export const MAX_APPROVER_WAKE_ATTEMPTS = 12;
/** un tentativo «in_corso» più vecchio di così è considerato interrotto (processo caduto) e si può riprendere */
export const APPROVER_WAKE_LEASE_MS = 5 * 60_000;

export type ApproverWake = {
  stato: "in_corso" | "svegliato" | "fallito";
  lavoroIssueId: string | null;
  tentativi: number;
  ultimoTentativo: string;
  ultimoErrore: string | null;
};

type IssueSvc = {
  create: (companyId: string, data: any) => Promise<{ id: string; identifier?: string | null; status: string }>;
};

export type ApproverWorkDeps = {
  issues: IssueSvc;
  wakeup: (agentId: string, options: Record<string, unknown>) => Promise<unknown>;
};

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function workDescription(input: {
  original: { id: string; identifier: string | null };
  approvalId: string;
  payload: VerificationChangePayload;
}) {
  const { original, approvalId, payload } = input;
  const ref = original.identifier ?? original.id;
  const rich = payload.richiedente;
  return [
    `Richiesta di modifica della Verifica di ${ref}, indirizzata a te (${payload.approvatoreIndicato?.nome}).`,
    "",
    `- Task: ${ref} (${original.id})`,
    `- Richiesta: ${approvalId}`,
    `- Richiedente: ${rich.nome ?? "board"} (${(rich.vendor ?? ["board"]).join("+")})`,
    `- Motivo: ${payload.motivo}`,
    "",
    "Verifica attuale:",
    payload.attuale,
    "",
    "Proposta:",
    payload.proposta,
    "",
    "Decidi tu, con una motivazione di almeno 30 caratteri (approva solo se la proposta è giusta per il task; "
      + "respingi se è superata o non motivata):",
    "",
    "```",
    `POST /api/issues/${original.id}/verifica/richieste/${approvalId}/decisione`,
    '{"decisione": "approva" | "respingi", "motivazione": "..."}',
    "```",
    "",
    "Alla decisione questo task si chiude da solo.",
    "",
    "## Verifica",
    "",
    `- la richiesta ${approvalId} risulta approvata o respinta dall'approvatore indicato`,
    "- la decisione ha una motivazione scritta di almeno 30 caratteri",
  ].join("\n");
}

export function verificationApproverWork(db: Db, deps: ApproverWorkDeps) {
  async function findWork(companyId: string, approvalId: string) {
    return db
      .select({ id: issues.id, status: issues.status })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, APPROVER_WORK_ORIGIN_KIND), eq(issues.originId, approvalId)))
      .orderBy(asc(issues.createdAt))
      .then((rows) => rows[0] ?? null);
  }

  /**
   * Riserva atomica del tentativo: un solo UPDATE condizionale, quindi di due chiamate in parallelo passa una sola
   * (l'altra trova «in_corso» e non fa niente). Niente da fare se già svegliato o se un altro tentativo è in corso
   * da meno di APPROVER_WAKE_LEASE_MS. Ritorna il numero del tentativo riservato, o null.
   */
  async function reserveWake(approvalId: string, now: Date): Promise<number | null> {
    const stato = sql`coalesce(${approvals.payload} -> 'risveglio' ->> 'stato', '')`;
    const tentativi = sql`coalesce((${approvals.payload} -> 'risveglio' ->> 'tentativi')::int, 0)`;
    const scadenza = new Date(now.getTime() - APPROVER_WAKE_LEASE_MS).toISOString();
    const rows = await db
      .update(approvals)
      .set({
        payload: sql`${approvals.payload} || jsonb_build_object('risveglio',
          coalesce(${approvals.payload} -> 'risveglio', '{}'::jsonb)
          || jsonb_build_object('stato', 'in_corso', 'tentativi', ${tentativi} + 1, 'ultimoTentativo', ${now.toISOString()}::text))`,
        updatedAt: now,
      })
      .where(and(
        eq(approvals.id, approvalId),
        eq(approvals.status, "pending"),
        sql`${stato} <> 'svegliato'`,
        sql`not (${stato} = 'in_corso'
          and (${approvals.payload} -> 'risveglio' ->> 'ultimoTentativo')::timestamptz > ${scadenza}::timestamptz)`,
      ))
      .returning({ payload: approvals.payload });
    const risveglio = (rows[0]?.payload as { risveglio?: ApproverWake } | undefined)?.risveglio;
    return risveglio ? risveglio.tentativi : null;
  }

  async function saveWake(approvalId: string, risveglio: ApproverWake) {
    // merge nel payload solo se ancora in attesa e se il tentativo è ancora il nostro: una decisione arrivata nel
    // frattempo, o un tentativo più recente dopo la scadenza, non si tocca
    await db
      .update(approvals)
      .set({ payload: sql`${approvals.payload} || ${JSON.stringify({ risveglio })}::jsonb`, updatedAt: new Date() })
      .where(and(
        eq(approvals.id, approvalId),
        eq(approvals.status, "pending"),
        sql`${approvals.payload} -> 'risveglio' ->> 'stato' = 'in_corso'`,
        sql`(${approvals.payload} -> 'risveglio' ->> 'tentativi')::int = ${risveglio.tentativi}`,
      ));
  }

  /**
   * Percorso idempotente: un solo task per richiesta (lo ritrova se c'è), poi il risveglio. Ritorna lo stato del
   * risveglio, o null se la richiesta non ne ha bisogno (non pendente, senza approvatore indicato, non di verifica).
   * Se è già svegliato o un altro tentativo è in corso non sveglia di nuovo e ritorna lo stato registrato.
   */
  async function ensure(approvalId: string, requestedBy?: { actorType: "user" | "agent" | "system"; actorId: string | null }) {
    const row = await db.select().from(approvals).where(eq(approvals.id, approvalId)).then((rows) => rows[0] ?? null);
    if (!row || row.type !== VERIFICATION_APPROVAL_TYPE || row.status !== "pending") return null;
    const payload = row.payload as unknown as VerificationChangePayload & { risveglio?: ApproverWake };
    const approver = payload.approvatoreIndicato;
    if (!approver) return null;
    const original = await db
      .select({ id: issues.id, identifier: issues.identifier })
      .from(issues)
      .where(eq(issues.id, payload.issueId))
      .then((rows) => rows[0] ?? null);
    if (!original) return null;

    const tentativi = await reserveWake(approvalId, new Date());
    if (tentativi === null) {
      const attuale = await db.select({ payload: approvals.payload }).from(approvals).where(eq(approvals.id, approvalId))
        .then((rows) => (rows[0]?.payload as { risveglio?: ApproverWake } | undefined)?.risveglio ?? null);
      return attuale;
    }
    let lavoroIssueId: string | null = null;
    let risveglio: ApproverWake;
    try {
      const existing = await findWork(row.companyId, approvalId);
      if (existing) {
        lavoroIssueId = existing.id;
      } else {
        const ref = original.identifier ?? original.id;
        const created = await deps.issues.create(row.companyId, {
          title: `Decidere la richiesta di modifica della Verifica · ${ref}`,
          description: workDescription({ original, approvalId, payload }),
          status: "todo",
          priority: "high",
          assigneeAgentId: approver.agentId,
          parentId: original.id,
          originKind: APPROVER_WORK_ORIGIN_KIND,
          originId: approvalId,
          // due percorsi in parallelo (richiesta e giro del server) trovano lo stesso task
          idempotencyKey: `verification_change_review:${approvalId}`,
        });
        lavoroIssueId = created.id;
      }
      const run = await deps.wakeup(approver.agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: APPROVER_WAKE_REASON,
        payload: { issueId: lavoroIssueId, verificaIssueId: original.id, approvalId, mutation: "verification_change.request" },
        idempotencyKey: `verification_change_review:${approvalId}:${tentativi}`,
        requestedByActorType: requestedBy?.actorType ?? "system",
        requestedByActorId: requestedBy?.actorId ?? null,
        contextSnapshot: {
          source: "issue.verification_change_requested",
          issueId: lavoroIssueId,
          taskId: lavoroIssueId,
          verificaIssueId: original.id,
          verificaIssueIdentifier: original.identifier,
          approvalId,
          attuale: payload.attuale,
          proposta: payload.proposta,
          motivo: payload.motivo,
          wakeReason: APPROVER_WAKE_REASON,
        },
      });
      if (!run) throw new Error("risveglio non accodato (agente in pausa, wake disattivato o sospeso)");
      risveglio = { stato: "svegliato", lavoroIssueId, tentativi, ultimoTentativo: new Date().toISOString(), ultimoErrore: null };
    } catch (error) {
      const errore = errorMessage(error);
      risveglio = { stato: "fallito", lavoroIssueId, tentativi, ultimoTentativo: new Date().toISOString(), ultimoErrore: errore };
      logger.warn({ err: error, approvalId, approverAgentId: approver.agentId, tentativi }, "risveglio dell'approvatore della verifica non riuscito");
      await logActivity(db, {
        companyId: row.companyId,
        actorType: "system",
        actorId: "verification-approver-work",
        action: "issue.verification_change_wake_failed",
        entityType: "issue",
        entityId: original.id,
        details: { approvalId, approvatoreAgentId: approver.agentId, lavoroIssueId, tentativi, errore },
      }).catch((err) => logger.error({ err, approvalId }, "registro del risveglio fallito non scritto"));
    }
    await saveWake(approvalId, risveglio);
    return risveglio;
  }

  /**
   * Giro di recupero: richieste di verifica pendenti con approvatore indicato e senza un risveglio riuscito
   * (comprese le arretrate, che non hanno traccia), le più vecchie prima, fino a MAX_APPROVER_WAKE_ATTEMPTS.
   */
  async function retryPending(input: { now: Date; limit: number }) {
    const rows = await db
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(
        eq(approvals.type, VERIFICATION_APPROVAL_TYPE),
        eq(approvals.status, "pending"),
        sql`${approvals.payload} -> 'approvatoreIndicato' ->> 'agentId' is not null`,
        sql`coalesce(${approvals.payload} -> 'risveglio' ->> 'stato', '') <> 'svegliato'`,
        sql`coalesce((${approvals.payload} -> 'risveglio' ->> 'tentativi')::int, 0) < ${MAX_APPROVER_WAKE_ATTEMPTS}`,
      ))
      .orderBy(asc(approvals.createdAt))
      .limit(input.limit);
    let svegliate = 0;
    let fallite = 0;
    for (const { id } of rows) {
      const esito = await ensure(id).catch((error) => {
        logger.error({ err: error, approvalId: id }, "giro di risveglio degli approvatori: richiesta saltata");
        return null;
      });
      if (esito?.stato === "svegliato") svegliate += 1;
      else if (esito?.stato === "fallito") fallite += 1;
    }
    return { esaminate: rows.length, svegliate, fallite };
  }

  /** Dopo la decisione: il task dell'approvatore si chiude con la prova. */
  async function closeWork(input: {
    companyId: string;
    approvalId: string;
    esito: string;
    originalRef: string;
    close: (issueId: string, comment: string) => Promise<unknown>;
  }) {
    const work = await findWork(input.companyId, input.approvalId);
    if (!work || work.status === "done" || work.status === "cancelled") return null;
    await input.close(
      work.id,
      [
        `PROVA 1: richiesta ${input.approvalId} su ${input.originalRef} ${input.esito} con la decisione registrata in approvals.payload`,
        `PROVA 2: la decisione registrata in approvals.payload ha la motivazione scritta di almeno 30 caratteri`,
      ].join("\n"),
    );
    return work.id;
  }

  /**
   * Dopo una riassegnazione (AGE-12128): il task dell'approvatore, se esiste ancora aperto, passa al nuovo approvatore
   * e `ensure` lo sveglia (il risveglio è stato azzerato nella richiesta).
   */
  async function reassignWork(approvalId: string, requestedBy?: { actorType: "user" | "agent" | "system"; actorId: string | null }) {
    const row = await db.select().from(approvals).where(eq(approvals.id, approvalId)).then((rows) => rows[0] ?? null);
    const approver = (row?.payload as unknown as VerificationChangePayload | undefined)?.approvatoreIndicato;
    if (!row || !approver) return null;
    const work = await findWork(row.companyId, approvalId);
    if (work && work.status !== "done" && work.status !== "cancelled") {
      await db.update(issues).set({ assigneeAgentId: approver.agentId, assigneeUserId: null, updatedAt: new Date() }).where(eq(issues.id, work.id));
    }
    return ensure(approvalId, requestedBy);
  }

  return { ensure, retryPending, closeWork, findWork, reassignWork };
}
