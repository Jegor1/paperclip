import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  normalizeVerificaText, VERIFICATION_APPROVAL_TYPE, vendorsOfAgent, vendorsOverlap,
} from "./issue-verification.js";
import type { VerificaWriter } from "./verifica-store.js";

/** Errore con stato HTTP: il socket lo traduce in risposta, il server lo traduce per l'attore. */
export class VerificaDaemonError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export const ORPHAN_ROWS_PER_HOUR = 20;
const HOUR_MS = 3_600_000;

type Row = { companyId: string; testo: string; attoreId: string | null; utenteId: string | null; approvazioneId: string | null };
type IssueInfo = { companyId: string; createdByAgentId: string | null; createdByUserId: string | null };
type Approval = {
  companyId: string; type: string; status: string; payload: Record<string, unknown>;
  requestedByAgentId: string | null; decidedByUserId: string | null;
};
type AgentInfo = { companyId: string; adapterType: string | null; adapterConfig: unknown };

/** Tutto ciò che il demone legge o scrive: l'implementazione SQL è sotto, i test usano una finta. */
export type DaemonStore = {
  findRow(issueId: string): Promise<Row | null>;
  findIssue(issueId: string): Promise<IssueInfo | null>;
  countOrphansByActor(identity: DaemonIdentity, sinceMs: number): Promise<number>;
  insertRow(input: { issueId: string; companyId: string; testo: string; identity: DaemonIdentity }): Promise<boolean>;
  findApproval(approvalId: string): Promise<Approval | null>;
  approvalLinkedToIssue(approvalId: string, issueId: string): Promise<boolean>;
  findAgent(agentId: string): Promise<AgentInfo | null>;
  /** La riga e il consumo persistente dell'approvazione cambiano nella stessa transazione. */
  updateRow(input: { issueId: string; companyId: string; testo: string; approvalId: string }): Promise<"updated" | "already_applied" | "used">;
};

export type DaemonIdentity = { agentId: string; companyId: string } | { userId: string; companyId: string };
export type JournalEntry = { attore: string | null; operazione: "insert" | "update-approved" | "unknown"; issueId: string | null; esito: string };

export type DaemonDeps = {
  store: DaemonStore;
  /** null = token non valido; errore = servizio non raggiungibile (si rifiuta lo stesso: fail closed). */
  identify(token: string): Promise<DaemonIdentity | null>;
  identifyUser?: (cookie: string, companyId: string) => Promise<DaemonIdentity | null>;
  journal(entry: JournalEntry): void;
  now?: () => number;
};

function isUuid(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

/** Il demone: ogni decisione parte dall'identità validata o dai dati del DB, mai dai campi dichiarati nel corpo. */
export function createDaemonWriter(deps: DaemonDeps): VerificaWriter {
  const now = deps.now ?? Date.now;
  const log = (entry: JournalEntry) => { try { deps.journal(entry); } catch { /* il journal non blocca la risposta */ } };

  async function insert(input: Parameters<VerificaWriter["insert"]>[0]) {
    let attore: string | null = null;
    const done = <T>(esito: string, result: T): T => { log({ attore, operazione: "insert", issueId: input.issueId, esito }); return result; };
    const fail = (status: number, code: string): never => { log({ attore, operazione: "insert", issueId: input.issueId, esito: code }); throw new VerificaDaemonError(status, code); };

    if (!input.actorToken && !input.actorCookie) fail(401, "token_assente");
    let identity: DaemonIdentity | null;
    try { identity = input.actorToken
      ? await deps.identify(input.actorToken)
      : await deps.identifyUser?.(input.actorCookie!, input.companyId) ?? null; }
    catch { return fail(503, "identita_non_verificabile"); }
    if (!identity) return fail(401, "token_non_valido");
    attore = "agentId" in identity ? identity.agentId : `user:${identity.userId}`;
    if (identity.companyId !== input.companyId) return fail(403, "altra_company");
    const testo = normalizeVerificaText(input.testo);

    const issue = await deps.store.findIssue(input.issueId);
    if (issue) {
      if (issue.companyId !== identity.companyId || ("agentId" in identity
        ? issue.createdByAgentId !== identity.agentId : issue.createdByUserId !== identity.userId)) return fail(403, "non_creatore");
    }
    const compare = (row: Row) =>
      row.companyId === input.companyId && ("agentId" in identity!
        ? row.attoreId === identity.agentId && row.utenteId === null
        : row.utenteId === identity.userId && row.attoreId === null) && normalizeVerificaText(row.testo) === testo
        ? done("uguale", "uguale" as const) : done("diversa", "diversa" as const);

    const existing = await deps.store.findRow(input.issueId);
    if (existing) return compare(existing);
    // La riga nasce prima del commit del task: finché il task non esiste conta nel tetto dell'attore.
    if (!issue && await deps.store.countOrphansByActor(identity, now() - HOUR_MS) >= ORPHAN_ROWS_PER_HOUR) {
      return fail(429, "troppe_righe_senza_task");
    }
    const inserted = await deps.store.insertRow({ issueId: input.issueId, companyId: input.companyId, testo, identity });
    if (inserted) return done("scritta", "scritta" as const);
    const raced = await deps.store.findRow(input.issueId);
    return raced ? compare(raced) : fail(503, "conflitto_senza_riga");
  }

  async function updateApproved(input: Parameters<VerificaWriter["updateApproved"]>[0]) {
    let attore: string | null = null;
    const fail = (status: number, code: string): never => { log({ attore, operazione: "update-approved", issueId: input.issueId, esito: code }); throw new VerificaDaemonError(status, code); };
    // Il testo del corpo non si usa: vale quello dell'approvazione.
    const approval = isUuid(input.approvalId) ? await deps.store.findApproval(input.approvalId) : null;
    if (!approval) return fail(404, "approvazione_assente");
    const row = await deps.store.findRow(input.issueId);
    if (!row) return fail(404, "riga_assente");
    const payload = approval.payload as {
      issueId?: unknown; proposta?: unknown;
      decisione?: { esito?: unknown; approvatore?: { agentId?: unknown; board?: unknown } };
    };
    if (approval.type !== VERIFICATION_APPROVAL_TYPE || approval.status !== "approved" || payload.decisione?.esito !== "approvata") return fail(403, "approvazione_non_approvata");
    if (approval.companyId !== row.companyId) return fail(403, "altra_company");
    if (payload.issueId !== input.issueId || !(await deps.store.approvalLinkedToIssue(input.approvalId, input.issueId))) return fail(403, "approvazione_di_un_altro_task");
    if (typeof payload.proposta !== "string" || payload.proposta.trim() === "") return fail(422, "testo_assente");
    const testo = normalizeVerificaText(payload.proposta);

    const deciso = payload.decisione.approvatore;
    if (approval.decidedByUserId && deciso?.board === true) {
      attore = `board:${approval.decidedByUserId}`;
    } else if (isUuid(deciso?.agentId)) {
      const approver = await deps.store.findAgent(deciso.agentId);
      if (!approver || approver.companyId !== approval.companyId) return fail(403, "approvatore_non_valido");
      attore = deciso.agentId;
      if (approval.requestedByAgentId) {
        if (approval.requestedByAgentId === deciso.agentId) return fail(403, "approvatore_uguale_al_richiedente");
        const requester = await deps.store.findAgent(approval.requestedByAgentId);
        if (!requester) return fail(403, "richiedente_non_valido");
        if (vendorsOverlap(vendorsOfAgent(requester), vendorsOfAgent(approver))) return fail(403, "stesso_vendor");
      }
    } else {
      return fail(403, "approvatore_non_valido");
    }

    const result = await deps.store.updateRow({ issueId: input.issueId, companyId: approval.companyId, testo, approvalId: input.approvalId });
    if (result === "already_applied") {
      log({ attore, operazione: "update-approved", issueId: input.issueId, esito: "gia_applicata" });
      return;
    }
    if (result === "used") return fail(409, "approvazione_gia_usata");
    log({ attore, operazione: "update-approved", issueId: input.issueId, esito: "aggiornata" });
  }

  return { insert, updateApproved };
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  return ((result as { rows?: unknown[] } | null)?.rows ?? []) as Array<Record<string, unknown>>;
}

export function createSqlDaemonStore(db: Db): DaemonStore {
  return {
    async findRow(issueId) {
      const r = rowsOf(await db.execute(sql`
        select company_id, testo, scritta_attore_id, scritta_utente_id, approvazione_id from verifica.issue_verifiche where issue_id = ${issueId}`))[0];
      return r ? { companyId: String(r.company_id), testo: String(r.testo),
        attoreId: r.scritta_attore_id ? String(r.scritta_attore_id) : null,
        utenteId: r.scritta_utente_id ? String(r.scritta_utente_id) : null,
        approvazioneId: r.approvazione_id ? String(r.approvazione_id) : null } : null;
    },
    async findIssue(issueId) {
      const r = rowsOf(await db.execute(sql`select company_id, created_by_agent_id, created_by_user_id from public.issues where id = ${issueId}`))[0];
      return r ? { companyId: String(r.company_id), createdByAgentId: r.created_by_agent_id ? String(r.created_by_agent_id) : null,
        createdByUserId: r.created_by_user_id ? String(r.created_by_user_id) : null } : null;
    },
    async countOrphansByActor(identity, sinceMs) {
      const agentId = "agentId" in identity ? identity.agentId : null;
      const userId = "userId" in identity ? identity.userId : null;
      const r = rowsOf(await db.execute(sql`
        select count(*)::int as n from verifica.issue_verifiche v
        where (v.scritta_attore_id = ${agentId} or v.scritta_utente_id = ${userId})
          and v.scritta_il > ${new Date(sinceMs).toISOString()}::timestamptz
          and not exists (select 1 from public.issues i where i.id = v.issue_id)`))[0];
      return Number(r?.n ?? 0);
    },
    async insertRow(input) {
      const agentId = "agentId" in input.identity ? input.identity.agentId : null;
      const userId = "userId" in input.identity ? input.identity.userId : null;
      const r = await db.execute(sql`
        insert into verifica.issue_verifiche (issue_id, company_id, testo, origine, scritta_per_agente_id, scritta_per_utente_id, scritta_attore_id, scritta_utente_id)
        values (${input.issueId}, ${input.companyId}, ${input.testo}, 'crea-task', ${agentId}, ${userId}, ${agentId}, ${userId})
        on conflict (issue_id) do nothing returning issue_id`);
      return rowsOf(r).length > 0;
    },
    async findApproval(approvalId) {
      const r = rowsOf(await db.execute(sql`
        select company_id, type, status, payload, requested_by_agent_id, decided_by_user_id from public.approvals where id = ${approvalId}`))[0];
      return r ? { companyId: String(r.company_id), type: String(r.type), status: String(r.status),
        payload: (r.payload ?? {}) as Record<string, unknown>,
        requestedByAgentId: r.requested_by_agent_id ? String(r.requested_by_agent_id) : null,
        decidedByUserId: r.decided_by_user_id ? String(r.decided_by_user_id) : null } : null;
    },
    async approvalLinkedToIssue(approvalId, issueId) {
      return rowsOf(await db.execute(sql`select 1 from public.issue_approvals where approval_id = ${approvalId} and issue_id = ${issueId}`)).length > 0;
    },
    async findAgent(agentId) {
      const r = rowsOf(await db.execute(sql`select company_id, adapter_type, adapter_config from public.agents where id = ${agentId}`))[0];
      return r ? { companyId: String(r.company_id), adapterType: r.adapter_type ? String(r.adapter_type) : null, adapterConfig: r.adapter_config } : null;
    },
    async updateRow(input) {
      return db.transaction(async (tx) => {
        const current = rowsOf(await tx.execute(sql`
          select testo, approvazione_id from verifica.issue_verifiche
          where issue_id = ${input.issueId} and company_id = ${input.companyId} for update`))[0];
        if (!current) return "used" as const;
        if (current.approvazione_id === input.approvalId) {
          return normalizeVerificaText(String(current.testo)) === input.testo ? "already_applied" as const : "used" as const;
        }
        const consumed = rowsOf(await tx.execute(sql`
          insert into verifica.approvazioni_consumate (approvazione_id, issue_id, company_id)
          values (${input.approvalId}, ${input.issueId}, ${input.companyId})
          on conflict (approvazione_id) do nothing returning approvazione_id`));
        if (consumed.length === 0) return "used" as const;
        await tx.execute(sql`
          update verifica.issue_verifiche set testo = ${input.testo}, origine = 'modifica-approvata', approvazione_id = ${input.approvalId}
          where issue_id = ${input.issueId} and company_id = ${input.companyId}`);
        return "updated" as const;
      });
    },
  };
}

/** Valida il token con GET /api/agents/me sull'URL fisso di configurazione: timeout breve, nessun token nei log. */
export function createAgentsMeIdentify(baseUrl: string, timeoutMs = 3_000, fetchImpl: typeof fetch = fetch) {
  const url = `${baseUrl.replace(/\/+$/, "").replace(/\/api$/, "")}/api/agents/me`;
  return async (token: string): Promise<DaemonIdentity | null> => {
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) throw new Error("agents/me non disponibile");
    const body = await res.json() as { id?: unknown; companyId?: unknown };
    return isUuid(body.id) && isUuid(body.companyId) ? { agentId: body.id, companyId: body.companyId } : null;
  };
}

/** Solo una sessione board verificata può scrivere una prima Verifica per un utente. */
export function createBoardSessionIdentify(baseUrl: string, timeoutMs = 3_000, fetchImpl: typeof fetch = fetch) {
  const root = baseUrl.replace(/\/+$/, "").replace(/\/api$/, "");
  return async (cookie: string, companyId: string): Promise<DaemonIdentity | null> => {
    if (!isUuid(companyId)) return null;
    const options = { headers: { cookie }, signal: AbortSignal.timeout(timeoutMs), redirect: "error" as const };
    const session = await fetchImpl(`${root}/api/auth/get-session`, options);
    if ([401, 403, 404].includes(session.status)) return null;
    if (!session.ok) throw new Error("sessione board non verificabile");
    const body = await session.json() as { session?: { id?: unknown; userId?: unknown } };
    const userId = body.session?.userId;
    if (typeof userId !== "string" || !userId || body.session?.id !== `paperclip:session:${userId}`) return null;
    const company = await fetchImpl(`${root}/api/companies/${companyId}`, options);
    if ([401, 403, 404].includes(company.status)) return null;
    if (!company.ok) throw new Error("accesso company non verificabile");
    const access = await company.json() as { id?: unknown };
    return access.id === companyId ? { userId, companyId } : null;
  };
}
