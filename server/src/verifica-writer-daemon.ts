import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";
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

async function main() {
  const file = process.env.PAPERCLIP_CREA_TASK_DATABASE_URL_FILE?.trim();
  if (!file) throw new Error("PAPERCLIP_CREA_TASK_DATABASE_URL_FILE richiesto dal demone");
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== "1") {
    throw new Error("Il demone crea-task richiede un solo socket passato da systemd");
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
