// Servizio crea-task separato (AGE-12202, opzione 2 di AGE-12185).
//
// Gira sulla stessa macchina del server Paperclip ma con un utente di sistema suo, e solo lui legge la credenziale di
// `paperclip_crea_task` (systemd LoadCredential=). Il server gli parla via HTTP su 127.0.0.1 (VerificaWriter).
// Il chiamante NON è autenticato: gli agenti sono processi figli del server e arrivano a 127.0.0.1 come lui. Perciò il
// servizio non si fida della richiesta: ogni scrittura la ricontrolla nel DB.
//   - insert: la riga non c'è; il task o non esiste ancora (creazione in corso, commit non ancora fatto) o è
//     appena nato con la stessa Verifica nella descrizione, oppure c'è una richiesta di modifica approvata con quel
//     testo. Un agente che chiama a mano non può quindi scegliere una Verifica diversa per un task già in vita.
//   - updateApproved: serve una richiesta `verification_change` approvata, legata a quel task, con quel testo come
//     proposta, partita dalla Verifica attuale, decisa dalla board o da un agente di vendor diverso dal richiedente.
import { createServer, type Server } from "node:http";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { VerificaWriter } from "./verifica-store.js";
import { normalizeVerificaText, parseVerifica } from "./issue-verification.js";

const APPROVAL_TYPE = "verification_change";
/** Un task senza riga può avere la prima Verifica scritta senza approvazione solo entro questo tempo dalla nascita. */
export const FRESH_ISSUE_WINDOW_MS = 5 * 60_000;
const MAX_BODY_BYTES = 256 * 1024;

export type StoreApproval = { id: string; companyId: string; type: string; status: string; payload: any };

export type CreaTaskStore = {
  issue(id: string): Promise<{ companyId: string; createdAt: Date; description: string | null } | null>;
  companyExists(id: string): Promise<boolean>;
  verifica(issueId: string): Promise<{ testo: string; companyId: string } | null>;
  approval(id: string): Promise<StoreApproval | null>;
  approvalLinkedToIssue(approvalId: string, issueId: string): Promise<boolean>;
  /** Vero se la riga è stata inserita, falso se c'era già (on conflict do nothing). */
  insert(input: { issueId: string; companyId: string; testo: string; agentId: string | null; userId: string | null }): Promise<boolean>;
  update(input: { issueId: string; testo: string; approvalId: string }): Promise<boolean>;
};

export class RefusedError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuid(value: unknown, name: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new RefusedError(400, "richiesta_non_valida", `${name} non valido`);
  return value;
}
function optionalUuid(value: unknown, name: string): string | null {
  return value == null ? null : uuid(value, name);
}
function testoOf(value: unknown): string {
  if (typeof value !== "string") throw new RefusedError(400, "richiesta_non_valida", "testo mancante");
  const testo = normalizeVerificaText(value);
  if (!testo) throw new RefusedError(400, "richiesta_non_valida", "testo vuoto");
  return testo;
}

function vendorsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase()) : [];
}

/** La richiesta è approvata da chi ne ha titolo: la board, o un agente di un vendor diverso dal richiedente. */
function approvedByEntitled(payload: any): boolean {
  const d = payload?.decisione;
  if (!d || d.esito !== "approvata") return false;
  const approver = d.approvatore ?? {};
  if (approver.board === true) return true;
  if (!approver.agentId) return false;
  const mine = vendorsOf(approver.vendor);
  if (mine.length === 0) return false;
  // Una richiesta di una persona non ha vendor: può approvarla qualunque agente titolato.
  if (!payload?.richiedente?.agentId) return true;
  if (payload?.richiedente?.agentId && payload.richiedente.agentId === approver.agentId) return false;
  const theirs = vendorsOf(payload?.richiedente?.vendor);
  if (theirs.length === 0) return false;
  return !mine.some((v) => theirs.includes(v));
}

async function checkApproval(store: CreaTaskStore, approvalId: string, issueId: string, companyId: string, testo: string,
  attuale: string | null): Promise<void> {
  const approval = await store.approval(approvalId);
  const refuse = (why: string) => new RefusedError(403, "approvazione_non_valida", `Scrittura rifiutata: ${why}.`);
  if (!approval) throw refuse("richiesta di Verifica inesistente");
  if (approval.type !== APPROVAL_TYPE) throw refuse("la richiesta non è una modifica di Verifica");
  if (approval.status !== "approved") throw refuse("la richiesta non è approvata");
  if (approval.companyId !== companyId) throw refuse("la richiesta è di un'altra azienda");
  const p = approval.payload ?? {};
  if (p.issueId !== issueId || !(await store.approvalLinkedToIssue(approvalId, issueId))) throw refuse("la richiesta riguarda un altro task");
  if (typeof p.proposta !== "string" || normalizeVerificaText(p.proposta) !== testo) throw refuse("il testo non è quello approvato");
  if (attuale !== null && (typeof p.attuale !== "string" || normalizeVerificaText(p.attuale) !== attuale)) {
    throw refuse("la richiesta non parte dalla Verifica attuale (già applicata o superata)");
  }
  if (!approvedByEntitled(p)) throw refuse("chi l'ha approvata non ne ha titolo (serve la board o un agente di vendor diverso dal richiedente)");
}

export function createCreaTaskHandler(store: CreaTaskStore, now: () => Date = () => new Date()) {
  async function insert(body: any): Promise<{ esito: "scritta" | "uguale" | "diversa" }> {
    const issueId = uuid(body?.issueId, "issueId");
    const companyId = uuid(body?.companyId, "companyId");
    const testo = testoOf(body?.testo);
    const agentId = optionalUuid(body?.agentId, "agentId");
    const userId = typeof body?.userId === "string" && body.userId.length <= 200 ? body.userId : null;

    const existing = await store.verifica(issueId);
    if (existing) {
      // riga già presente: non si tocca, si dice solo se è lo stesso testo (nuovo tentativo dopo un commit fallito)
      return { esito: existing.companyId === companyId && normalizeVerificaText(existing.testo) === testo ? "uguale" : "diversa" };
    }
    const issue = await store.issue(issueId);
    if (!issue) {
      // creazione in corso: il commit del task viene dopo questa scrittura. L'azienda deve almeno esistere.
      if (!(await store.companyExists(companyId))) throw new RefusedError(403, "azienda_sconosciuta", "Scrittura rifiutata: azienda inesistente.");
    } else {
      if (issue.companyId !== companyId) throw new RefusedError(403, "azienda_diversa", "Scrittura rifiutata: il task è di un'altra azienda.");
      const fresh = now().getTime() - issue.createdAt.getTime() <= FRESH_ISSUE_WINDOW_MS;
      const recorded = fresh ? parseVerifica(issue.description) : null;
      if (!(fresh && recorded?.count === 1 && recorded.text === testo)) {
        const approvalId = typeof body?.approvalId === "string" ? uuid(body.approvalId, "approvalId") : null;
        if (!approvalId) {
          throw new RefusedError(403, "task_con_storia",
            "Scrittura rifiutata: la Verifica non corrisponde alla descrizione del task appena creato o il task esiste da tempo; serve una richiesta approvata (approvalId).");
        }
        await checkApproval(store, approvalId, issueId, companyId, testo, null);
      }
    }
    const inserted = await store.insert({ issueId, companyId, testo, agentId, userId });
    if (inserted) return { esito: "scritta" };
    const again = await store.verifica(issueId);
    return { esito: again && again.companyId === companyId && normalizeVerificaText(again.testo) === testo ? "uguale" : "diversa" };
  }

  async function updateApproved(body: any): Promise<{ ok: true }> {
    const issueId = uuid(body?.issueId, "issueId");
    const approvalId = uuid(body?.approvalId, "approvalId");
    const testo = testoOf(body?.testo);
    const current = await store.verifica(issueId);
    if (!current) throw new RefusedError(404, "verifica_assente", "Verifica del task non trovata.");
    await checkApproval(store, approvalId, issueId, current.companyId, testo, normalizeVerificaText(current.testo));
    if (!(await store.update({ issueId, testo, approvalId }))) throw new RefusedError(404, "verifica_assente", "Verifica del task non trovata.");
    return { ok: true };
  }

  return async function handle(method: string, path: string, body: unknown): Promise<{ status: number; body: unknown }> {
    try {
      if (method === "GET" && path === "/salute") return { status: 200, body: { ok: true } };
      if (method === "POST" && path === "/verifica/insert") return { status: 200, body: await insert(body) };
      if (method === "POST" && path === "/verifica/update-approved") return { status: 200, body: await updateApproved(body) };
      return { status: 404, body: { code: "non_trovato" } };
    } catch (error) {
      if (error instanceof RefusedError) return { status: error.status, body: { code: error.code, error: error.message } };
      return { status: 500, body: { code: "errore_interno" } };
    }
  };
}

function rowsOf(result: unknown): Array<Record<string, any>> {
  if (Array.isArray(result)) return result as Array<Record<string, any>>;
  return ((result as { rows?: unknown[] } | null)?.rows ?? []) as Array<Record<string, any>>;
}

/** Store sulla connessione `paperclip_crea_task` (scrive in verifica.*, legge issues/approvals: grant in irrigidisci.sql). */
export function createSqlCreaTaskStore(db: Db): CreaTaskStore {
  return {
    async issue(id) {
      const r = rowsOf(await db.execute(sql`select company_id, created_at, description from public.issues where id = ${id}`))[0];
      return r ? { companyId: String(r.company_id), createdAt: new Date(r.created_at), description: r.description == null ? null : String(r.description) } : null;
    },
    async companyExists(id) {
      return rowsOf(await db.execute(sql`select 1 as x from public.companies where id = ${id}`)).length > 0;
    },
    async verifica(issueId) {
      const r = rowsOf(await db.execute(sql`select testo, company_id from verifica.issue_verifiche where issue_id = ${issueId}`))[0];
      return r ? { testo: String(r.testo), companyId: String(r.company_id) } : null;
    },
    async approval(id) {
      const r = rowsOf(await db.execute(sql`select id, company_id, type, status, payload from public.approvals where id = ${id}`))[0];
      return r ? { id: String(r.id), companyId: String(r.company_id), type: String(r.type), status: String(r.status), payload: r.payload } : null;
    },
    async approvalLinkedToIssue(approvalId, issueId) {
      return rowsOf(await db.execute(sql`
        select 1 as x from public.issue_approvals where approval_id = ${approvalId} and issue_id = ${issueId}`)).length > 0;
    },
    async insert(i) {
      const r = await db.execute(sql`
        insert into verifica.issue_verifiche (issue_id, company_id, testo, origine, scritta_per_agente_id, scritta_per_utente_id)
        values (${i.issueId}, ${i.companyId}, ${i.testo}, 'crea-task', ${i.agentId}, ${i.userId})
        on conflict (issue_id) do nothing returning issue_id`);
      return rowsOf(r).length > 0;
    },
    async update(i) {
      const r = await db.execute(sql`
        update verifica.issue_verifiche set testo = ${i.testo}, origine = 'modifica-approvata', approvazione_id = ${i.approvalId}
        where issue_id = ${i.issueId} returning issue_id`);
      return rowsOf(r).length > 0;
    },
  };
}

export function startCreaTaskServer(handle: ReturnType<typeof createCreaTaskHandler>, port: number, host = "127.0.0.1"): Promise<Server> {
  if (host !== "127.0.0.1" && host !== "::1") throw new Error("il servizio crea-task ascolta solo su loopback");
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) tooBig = true; else chunks.push(c);
    });
    req.on("end", async () => {
      let status = 400; let out: unknown = { code: "richiesta_non_valida" };
      if (!tooBig) {
        let body: unknown = null;
        let ok = true;
        if (chunks.length) { try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { ok = false; } }
        if (ok) ({ status, body: out } = await handle(req.method ?? "GET", (req.url ?? "/").split("?")[0]!, body));
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

/** Lato server: VerificaWriter che parla con il servizio. */
export function createHttpVerificaWriter(baseUrl: string, fetchImpl: typeof fetch = fetch): VerificaWriter {
  const url = new URL(baseUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("PAPERCLIP_CREA_TASK_SERVICE_URL deve puntare a 127.0.0.1 (stessa macchina)");
  }
  async function call(path: string, body: unknown): Promise<any> {
    const res = await fetchImpl(new URL(path, url), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`crea-task ${res.status} ${json?.code ?? ""}: ${json?.error ?? ""}`.trim());
    return json;
  }
  return {
    async insert(input) { return (await call("/verifica/insert", input)).esito; },
    async updateApproved(input) { await call("/verifica/update-approved", input); },
  };
}
