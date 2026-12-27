// Verifica separata (AGE-5951, sopra il contratto DB di AGE-5947).
//
// La Verifica che conta sta in `verifica.issue_verifiche`. Si legge con la connessione ordinaria dell'app; si scrive
// solo con la connessione esclusiva `paperclip_crea_task`, che il server apre da un file indicato in
// PAPERCLIP_CREA_TASK_DATABASE_URL_FILE e che non è mai raggiungibile da un token agente: nessuna rotta accetta un
// URL, un ruolo o un attore dal corpo della richiesta. Senza quel file il server resta sulla regola di AGE-5163
// (sezione «## Verifica» nella descrizione, immutabile) e la tabella, se c'è, è comunque in sola lettura per l'app.
//
// La sezione «## Verifica» resta anche nella descrizione salvata, sempre uguale alla Verifica autorevole: chi legge
// la descrizione (agenti, prompt, vecchi client) la vede ancora; la toglie una migrazione successiva (contratto, punto 5).
import { readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { sql } from "drizzle-orm";
import { createDb, type Db } from "@paperclipai/db";
import { conflict, HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { normalizeVerificaText, parseVerifica, replaceVerificaSection } from "./issue-verification.js";
import { createHttpVerificaWriter } from "./crea-task-service.js";

export type StoredVerifica = {
  testo: string;
  versione: number;
  origine: string;
  scrittaIl: string | null;
  aggiornataIl: string | null;
};

/** Codici Postgres con cui la lettura ricade sulla regola vecchia: schema o tabella assenti, permesso mancante. */
const READ_FALLBACK_CODES = new Set(["3F000", "42P01", "42501"]);

function pgCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  return ((result as { rows?: unknown[] } | null)?.rows ?? []) as Array<Record<string, unknown>>;
}

function iso(value: unknown): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

export async function readStoredVerifica(db: Db, issueId: string): Promise<StoredVerifica | null> {
  // I db finti dei test di rotta non hanno execute: per loro la tabella non c'è.
  if (typeof (db as { execute?: unknown }).execute !== "function") return null;
  try {
    const result = await db.execute(sql`
      select testo, versione, origine, scritta_il, aggiornata_il
      from verifica.issue_verifiche where issue_id = ${issueId}`);
    const row = rowsOf(result)[0];
    if (!row) return null;
    return {
      testo: String(row.testo ?? ""),
      versione: Number(row.versione ?? 1),
      origine: String(row.origine ?? ""),
      scrittaIl: iso(row.scritta_il),
      aggiornataIl: iso(row.aggiornata_il),
    };
  } catch (error) {
    if (READ_FALLBACK_CODES.has(pgCode(error) ?? "")) return null;
    throw error;
  }
}

/** Il task con la descrizione allineata alla Verifica autorevole (la riga in tabella vince sulla sezione salvata). */
export async function withAuthoritativeVerifica<T extends { id: string; description: string | null }>(
  db: Db,
  issue: T,
): Promise<T & { verificaSalvata: StoredVerifica | null }> {
  const stored = await readStoredVerifica(db, issue.id);
  if (!stored) return { ...issue, verificaSalvata: null };
  const parsed = parseVerifica(issue.description);
  const description = parsed.count === 1 && parsed.text === normalizeVerificaText(stored.testo)
    ? issue.description
    : replaceVerificaSection(issue.description, stored.testo);
  return { ...issue, description, verificaSalvata: stored };
}

/** Campo `verifica` delle risposte: da dove viene e il testo, separato dalla descrizione. */
export function verificaView(stored: StoredVerifica | null, description: string | null) {
  if (stored) {
    return { testo: stored.testo, fonte: "tabella" as const, versione: stored.versione, origine: stored.origine,
      scrittaIl: stored.scrittaIl, aggiornataIl: stored.aggiornataIl };
  }
  const parsed = parseVerifica(description);
  if (parsed.count === 0) return null;
  return { testo: parsed.text ?? "", fonte: "descrizione" as const, versione: null, origine: null, scrittaIl: null, aggiornataIl: null };
}

// ---------------------------------------------------------------------------------------------------------------
// Scrittura esclusiva

export type VerificaWriter = {
  /**
   * Prima scrittura (alla creazione, o su un task che non ce l'ha). Se la riga c'è già (task che ha la sua Verifica,
   * o riga rimasta da un tentativo il cui commit non è riuscito) non la tocca e dice se il testo è lo stesso.
   */
  insert(input: { issueId: string; companyId: string; testo: string; agentId?: string | null; userId?: string | null; approvalId?: string | null }): Promise<"scritta" | "uguale" | "diversa">;
  /** Modifica approvata da un vendor diverso (o da Jegor). */
  updateApproved(input: { issueId: string; testo: string; approvalId: string }): Promise<void>;
};

let writer: VerificaWriter | null = null;
/** Vero quando il server deve scrivere ogni Verifica in tabella: senza connessione esclusiva non crea task con Verifica. */
let required = false;

export function getVerificaWriter(): VerificaWriter | null {
  return writer;
}

/** Solo per i test e per il servizio crea-task: sostituisce la connessione esclusiva. */
export function setVerificaWriter(next: VerificaWriter | null, options: { required?: boolean } = {}) {
  writer = next;
  required = options.required ?? next !== null;
}

/**
 * Prima scrittura della Verifica (creazione del task, o prima Verifica di un task che non l'aveva). Si chiama per
 * ultima prima del commit del task: se la scrittura esclusiva non riesce l'errore risale e il task non nasce (né
 * cambia), così nessuna risposta 201/200 arriva senza la riga autorevole. Senza connessione esclusiva, e se non è
 * richiesta, il server resta esplicitamente sulla regola della descrizione (AGE-5163).
 *
 * Le due connessioni non condividono il commit: se il task non arriva al commit dopo la scrittura, la riga resta.
 * Non la si può cancellare (il DB lo vieta), quindi non deve poter diventare la Verifica di un altro testo: un nuovo
 * tentativo sullo stesso task con lo stesso testo la riusa ("gia-presente"), con un testo diverso riceve 409 e la
 * riga resta com'era.
 */
export async function writeFirstVerifica(input: {
  issueId: string; companyId: string; testo: string; agentId?: string | null; userId?: string | null; approvalId?: string | null;
}): Promise<"scritta" | "gia-presente" | "non-configurata"> {
  if (!writer) {
    if (!required) return "non-configurata";
    throw new HttpError(503, "La Verifica si scrive solo con la connessione di crea-task, che su questo server non è disponibile: task non salvato.",
      { code: "verifica_scrittura_non_configurata" });
  }
  let esito: "scritta" | "uguale" | "diversa";
  try {
    esito = await writer.insert(input);
  } catch (error) {
    logger.error({ err: error, issueId: input.issueId }, "Verifica non scritta da crea-task");
    throw new HttpError(503, "La Verifica non è stata scritta con la connessione di crea-task: task non salvato. Riprova.",
      { code: "verifica_scrittura_fallita" });
  }
  if (esito === "diversa") {
    throw conflict("Questo task ha già una Verifica diversa, scritta da crea-task: si cambia solo con una richiesta approvata.",
      { code: "verifica_presente_diversa" });
  }
  return esito === "scritta" ? "scritta" : "gia-presente";
}

export function createSqlVerificaWriter(writerDb: Db): VerificaWriter {
  return {
    async insert(input) {
      const testo = normalizeVerificaText(input.testo);
      const result = await writerDb.execute(sql`
        insert into verifica.issue_verifiche (issue_id, company_id, testo, origine, scritta_per_agente_id, scritta_per_utente_id)
        values (${input.issueId}, ${input.companyId}, ${testo}, 'crea-task',
          ${input.agentId ?? null}, ${input.userId ?? null})
        on conflict (issue_id) do nothing
        returning issue_id`);
      if (rowsOf(result).length > 0) return "scritta";
      const existing = rowsOf(await writerDb.execute(sql`
        select testo, company_id from verifica.issue_verifiche where issue_id = ${input.issueId}`))[0];
      if (!existing) throw new Error(`Verifica di ${input.issueId}: conflitto senza riga`);
      return String(existing.company_id) === input.companyId && normalizeVerificaText(String(existing.testo)) === testo
        ? "uguale" : "diversa";
    },
    async updateApproved(input) {
      const result = await writerDb.execute(sql`
        update verifica.issue_verifiche
        set testo = ${normalizeVerificaText(input.testo)}, origine = 'modifica-approvata', approvazione_id = ${input.approvalId}
        where issue_id = ${input.issueId}
        returning issue_id`);
      if (rowsOf(result).length === 0) throw new Error(`Verifica di ${input.issueId} non trovata`);
    },
  };
}

/**
 * La credenziale esclusiva vale solo se gli agenti non la possono leggere. Il server non parte se gira con lo stesso
 * utente di sistema degli agenti (PAPERCLIP_AGENTI_UTENTE, di norma `agenzia`: un file leggibile dal server lo
 * leggerebbero anche loro) o se il file non è suo e solo suo (0400/0600).
 */
export function assertCredentialIsolated(file: string, env: NodeJS.ProcessEnv = process.env,
  current: { uid: number; username: string } = { uid: process.getuid?.() ?? -1, username: userInfo().username }) {
  const agentiUtente = env.PAPERCLIP_AGENTI_UTENTE?.trim() || "agenzia";
  if (current.username === agentiUtente) {
    throw new Error(`PAPERCLIP_CREA_TASK_DATABASE_URL_FILE: il server gira come «${agentiUtente}», lo stesso utente degli agenti, `
      + "che leggerebbero la credenziale di crea-task. Serve un utente di sistema proprio per il server (packages/db/verifica/LEGGIMI.md)");
  }
  const info = statSync(file);
  if (info.uid !== current.uid || (info.mode & 0o077) !== 0) {
    throw new Error("PAPERCLIP_CREA_TASK_DATABASE_URL_FILE deve essere del server e leggibile solo da lui (0400 o 0600)");
  }
}

/**
 * All'avvio: apre la connessione esclusiva se PAPERCLIP_CREA_TASK_DATABASE_URL_FILE indica un file leggibile.
 * L'URL non passa mai da variabili d'ambiente in chiaro né da argomenti: si legge dal file e non si registra.
 */
export function configureVerificaWriterFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const serviceUrl = env.PAPERCLIP_CREA_TASK_SERVICE_URL?.trim();
  if (serviceUrl) {
    // AGE-12202: la credenziale sta solo nel servizio crea-task (utente suo); il server non la vede mai.
    required = true;
    writer = createHttpVerificaWriter(serviceUrl);
    logger.info("Verifica separata: scrittura esclusiva delegata al servizio crea-task");
    return writer;
  }
  const file = env.PAPERCLIP_CREA_TASK_DATABASE_URL_FILE?.trim();
  required = Boolean(file) || env.PAPERCLIP_VERIFICA_SEPARATA?.trim() === "obbligatoria";
  if (!file && required) {
    throw new Error("PAPERCLIP_VERIFICA_SEPARATA=obbligatoria senza PAPERCLIP_CREA_TASK_DATABASE_URL_FILE: il server non parte");
  }
  if (!file) {
    logger.info("Verifica separata: scrittura esclusiva non configurata, resta la regola sulla descrizione (AGE-5163)");
    return null;
  }
  assertCredentialIsolated(file, env);
  const url = readFileSync(file, "utf8").trim();
  if (!url) throw new Error("PAPERCLIP_CREA_TASK_DATABASE_URL_FILE è vuoto");
  writer = createSqlVerificaWriter(createDb(url));
  logger.info("Verifica separata: scrittura esclusiva configurata (paperclip_crea_task)");
  return writer;
}
