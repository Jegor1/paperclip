import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { createDb } from "@paperclipai/db";
import { createAgentsMeIdentify, createBoardSessionIdentify, createDaemonWriter, createSqlDaemonStore } from "./services/verifica-daemon.js";
import { createVerificaSocketServer } from "./services/verifica-socket.js";

/** The URL file must belong exclusively to the daemon's dedicated Unix user. */
export function readIsolatedVerificaUrl(file: string, env: NodeJS.ProcessEnv = process.env,
  current: { uid: number; username: string } = { uid: process.getuid?.() ?? -1, username: userInfo().username }) {
  if (current.username === (env.PAPERCLIP_AGENTI_UTENTE?.trim() || "agenzia")) {
    throw new Error("Il demone crea-task non può girare con l'utente degli agenti");
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== current.uid || (info.mode & 0o077) !== 0) {
      throw new Error("Il file URL crea-task deve appartenere solo all'utente del demone (0400 o 0600)");
    }
    const url = readFileSync(fd, "utf8").trim();
    if (!url) throw new Error("Il file URL crea-task è vuoto");
    return url;
  } finally {
    closeSync(fd);
  }
}

/** The inherited socket must be reachable only by its owner: the agents' UID must get EACCES. */
export function assertSocketIsolated(info: { mode: number; uid: number; isSocket(): boolean },
  agentUid: number | null = null) {
  if (!info.isSocket()) throw new Error("Il descrittore 3 non è un socket Unix");
  if ((info.mode & 0o077) !== 0) throw new Error("Il socket crea-task deve avere permessi 0600 o più stretti");
  if (agentUid !== null && info.uid === agentUid) throw new Error("Il socket crea-task non può appartenere all'utente degli agenti");
}

/** Senza il socket di systemd il demone non parte: non apre mai un listener proprio. */
export function assertSystemdSocketEnv(env: NodeJS.ProcessEnv, pid: number) {
  if (env.LISTEN_PID !== String(pid) || env.LISTEN_FDS !== "1") {
    throw new Error("Il demone crea-task richiede un solo socket passato da systemd");
  }
}

async function main() {
  const credDir = process.env.CREDENTIALS_DIRECTORY?.trim();
  if (!credDir) throw new Error("CREDENTIALS_DIRECTORY/db-url richiesto dal demone");
  const file = resolve(credDir, "db-url");
  const apiUrl = process.env.PAPERCLIP_CREA_TASK_API_URL?.trim();
  if (!apiUrl || !/^https?:\/\//.test(apiUrl)) throw new Error("PAPERCLIP_CREA_TASK_API_URL (URL fisso del server) richiesto dal demone");
  assertSystemdSocketEnv(process.env, process.pid);
  // fstat on the inherited fd always reports 0140777 on Linux: check the socket path and its directory instead.
  const socketPath = process.env.PAPERCLIP_CREA_TASK_SOCKET?.trim();
  if (socketPath) {
    assertSocketIsolated(lstatSync(socketPath));
    const dir = lstatSync(dirname(socketPath));
    if (!dir.isDirectory() || (dir.mode & 0o077) !== 0) throw new Error("La cartella del socket crea-task deve essere 0700");
  }
  const db = createDb(readIsolatedVerificaUrl(file));
  // Fail closed: senza la colonna dell'attore (migrazione 0601 / irrigidisci.sql) il demone non parte.
  const col = await db.execute(sql`select column_name from information_schema.columns where table_schema = 'verifica' and table_name = 'issue_verifiche' and column_name in ('scritta_attore_id', 'scritta_utente_id')`);
  if (((col as { rows?: unknown[] }).rows ?? (col as unknown as unknown[])).length !== 2) throw new Error("mancano le colonne dell'attore nella Verifica");
  const ledger = await db.execute(sql`select 1 from information_schema.tables where table_schema = 'verifica' and table_name = 'approvazioni_consumate'`);
  if (((ledger as { rows?: unknown[] }).rows ?? (ledger as unknown as unknown[])).length === 0) throw new Error("manca verifica.approvazioni_consumate");
  // Journal: attore, operazione, issue e esito; mai token né testi.
  const journal = (entry: import("./services/verifica-daemon.js").JournalEntry) =>
    process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);
  const writer = createDaemonWriter({
    store: createSqlDaemonStore(db),
    identify: createAgentsMeIdentify(apiUrl),
    identifyUser: createBoardSessionIdentify(apiUrl),
    journal,
  });
  const server = createVerificaSocketServer(writer, journal);
  server.listen({ fd: 3 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    // Neither the URL nor a driver error (which may contain it) may reach the journal.
    process.stderr.write("Il demone crea-task non è partito\n");
    process.exitCode = 1;
  });
}
