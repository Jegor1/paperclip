// AGE-6934: la Verifica canonica (verifica.issue_verifiche) la scrive solo la connessione paperclip_crea_task, con
// credenziali diverse da quelle dell'app. L'app la legge soltanto. Senza questa connessione il server non scrive
// Verifiche (503) e, con un DB esterno, non parte: niente ripiego sulle credenziali ordinarie.
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import {
  CREA_TASK_ROLE,
  createDb,
  creaTaskConnectionString,
  ensureCreaTaskRole,
  issueVerifiche,
  verificaRevisioni,
  type Db,
} from "@paperclipai/db";
import { HttpError } from "../errors.js";

let creaTaskDb: Db | null = null;

export function setCreaTaskDb(db: Db | null) {
  creaTaskDb = db;
}

export function requireCreaTaskDb(): Db {
  if (!creaTaskDb) {
    throw new HttpError(
      503,
      "Scrittura della Verifica non disponibile: manca la connessione paperclip_crea_task (AGE-6934). Avvisa IT.",
      { code: "confine_verifica_assente" },
    );
  }
  return creaTaskDb;
}

/** Valore di paperclip.attore nello storico: chi ha chiesto la scrittura, dichiarato dal server. */
export function attoreDichiarato(actor: { agentId?: string | null; userId?: string | null }): string {
  if (actor.agentId) return `agent:${actor.agentId}`;
  if (actor.userId) return `user:${actor.userId}`;
  return "sistema";
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function dichiaraAttore(tx: Tx, actor: { agentId?: string | null; userId?: string | null }) {
  await tx.execute(sql`SELECT set_config('paperclip.attore', ${attoreDichiarato(actor)}, true)`);
}

/**
 * Prima scrittura alla creazione del task, sulla connessione crea-task. Va chiamata dopo l'INSERT del task e
 * prima del suo COMMIT: se fallisce, il task non nasce. Se invece fallisce dopo la transazione dell'app, resta una
 * riga canonica di un task mai nato (id casuale, nessuno la legge): è il caso documentato in LEGGIMI.md.
 */
export async function scriviVerificaAllaCreazione(input: {
  issueId: string;
  companyId: string;
  testo: string;
  agentId: string | null;
  userId: string | null;
}) {
  const db = requireCreaTaskDb();
  await db.transaction(async (tx) => {
    await dichiaraAttore(tx, { agentId: input.agentId, userId: input.userId });
    await tx.insert(issueVerifiche).values({
      issueId: input.issueId,
      companyId: input.companyId,
      testo: input.testo,
      origine: "crea-task",
      scrittaPerAgenteId: input.agentId,
      scrittaPerUtenteId: input.userId,
    });
  });
}

/** Testo canonico della Verifica (null se il task non ne ha una). Lettura con il ruolo dell'app. */
export async function verificaCanonica(db: Pick<Db, "select">, issueId: string): Promise<string | null> {
  const rows = await db.select({ testo: issueVerifiche.testo }).from(issueVerifiche).where(eq(issueVerifiche.issueId, issueId));
  return rows[0]?.testo ?? null;
}

/** Storico append-only della Verifica e della descrizione di un task, dal più vecchio. */
export async function storicoVerifica(db: Db, issueId: string) {
  return db
    .select({
      id: verificaRevisioni.id,
      campo: verificaRevisioni.campo,
      operazione: verificaRevisioni.operazione,
      prima: verificaRevisioni.prima,
      dopo: verificaRevisioni.dopo,
      versione: verificaRevisioni.versione,
      motivo: verificaRevisioni.motivo,
      approvazioneId: verificaRevisioni.approvazioneId,
      richiedenteAgenteId: verificaRevisioni.richiedenteAgenteId,
      richiedenteUtenteId: verificaRevisioni.richiedenteUtenteId,
      attoreDichiarato: verificaRevisioni.attoreDichiarato,
      dbSessionUser: verificaRevisioni.dbSessionUser,
      txid: verificaRevisioni.txid,
      registrataIl: verificaRevisioni.registrataIl,
    })
    .from(verificaRevisioni)
    .where(eq(verificaRevisioni.issueId, issueId))
    .orderBy(asc(verificaRevisioni.id));
}

function secretFromEnv(env: NodeJS.ProcessEnv): string | null {
  const file = env.PAPERCLIP_CREA_TASK_DATABASE_URL_FILE?.trim();
  if (file) return readFileSync(file, "utf8").trim() || null;
  return env.PAPERCLIP_CREA_TASK_DATABASE_URL?.trim() || null;
}

/**
 * DB esterno: la stringa di connessione di crea-task arriva da PAPERCLIP_CREA_TASK_DATABASE_URL_FILE (file messo
 * da IT) o PAPERCLIP_CREA_TASK_DATABASE_URL. Si rifiuta l'avvio se manca, se non entra come paperclip_crea_task o
 * se verifica.stato_confine(ruolo dell'app) ha un controllo non superato.
 */
export async function connettiCreaTaskEsterno(appDb: Db, env: NodeJS.ProcessEnv = process.env): Promise<Db> {
  const url = secretFromEnv(env);
  if (!url) {
    throw new Error(
      "Avvio rifiutato (AGE-6934): manca PAPERCLIP_CREA_TASK_DATABASE_URL_FILE. La Verifica la scrive solo paperclip_crea_task, "
        + "con credenziali sue: IT la prepara con packages/db/verifica (irrigidisci.sql e password-crea-task.sh).",
    );
  }
  const crea = createDb(url);
  const [who] = await crea.execute<{ session_user: string }>(sql`SELECT session_user`);
  if (who?.session_user !== CREA_TASK_ROLE) {
    throw new Error(`Avvio rifiutato (AGE-6934): la connessione crea-task entra come ${who?.session_user ?? "?"}, non come ${CREA_TASK_ROLE}.`);
  }
  const [app] = await appDb.execute<{ session_user: string }>(sql`SELECT session_user`);
  if (app?.session_user === CREA_TASK_ROLE) {
    throw new Error("Avvio rifiutato (AGE-6934): l'app usa le credenziali di paperclip_crea_task.");
  }
  const stato = await appDb
    .execute<{ controllo: string; ok: boolean; dettaglio: string }>(sql`SELECT controllo, ok, dettaglio FROM verifica.stato_confine(session_user)`)
    .catch((error: unknown) => {
      throw new Error(`Avvio rifiutato (AGE-6934): confine della Verifica non installato (verifica.stato_confine: ${(error as Error).message}).`);
    });
  const ko = [...stato].filter((row) => !row.ok);
  if (ko.length > 0) {
    throw new Error(`Avvio rifiutato (AGE-6934): confine della Verifica incompleto: ${ko.map((r) => `${r.controllo} ${r.dettaglio}`.trim()).join("; ")}.`);
  }
  return crea;
}

/**
 * Postgres embedded (sviluppo, prove locali): il server è superuser del suo cluster, crea il login crea-task con
 * una password casuale di questo processo e ci si collega. Il ruolo dell'app resta superuser: il confine vero
 * c'è solo con il DB esterno messo da IT.
 */
export async function connettiCreaTaskEmbedded(adminConnectionString: string): Promise<Db> {
  const password = randomBytes(24).toString("base64url");
  await ensureCreaTaskRole(adminConnectionString, password);
  return createDb(creaTaskConnectionString(adminConnectionString, password));
}
