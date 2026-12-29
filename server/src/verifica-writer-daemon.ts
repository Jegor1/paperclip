import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createDb } from "@paperclipai/db";
import { createSqlVerificaWriter } from "./services/verifica-sql-writer.js";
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

async function main() {
  const file = process.env.PAPERCLIP_CREA_TASK_DATABASE_URL_FILE?.trim();
  if (!file) throw new Error("PAPERCLIP_CREA_TASK_DATABASE_URL_FILE richiesto dal demone");
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== "1") {
    throw new Error("Il demone crea-task richiede un solo socket passato da systemd");
  }
  // fstat on the inherited fd always reports 0140777 on Linux: check the socket path and its directory instead.
  const socketPath = process.env.PAPERCLIP_CREA_TASK_SOCKET?.trim();
  if (socketPath) {
    assertSocketIsolated(lstatSync(socketPath));
    const dir = lstatSync(dirname(socketPath));
    if (!dir.isDirectory() || (dir.mode & 0o077) !== 0) throw new Error("La cartella del socket crea-task deve essere 0700");
  }
  const writer = createSqlVerificaWriter(createDb(readIsolatedVerificaUrl(file)));
  const server = createVerificaSocketServer(writer);
  server.listen({ fd: 3 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    // Neither the URL nor a driver error (which may contain it) may reach the journal.
    process.stderr.write("Il demone crea-task non è partito\n");
    process.exitCode = 1;
  });
}
