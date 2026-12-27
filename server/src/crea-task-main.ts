// Avvio del servizio crea-task (AGE-12202). Utente di sistema dedicato; la credenziale arriva da systemd
// LoadCredential= (cartella in $CREDENTIALS_DIRECTORY) o da PAPERCLIP_CREA_TASK_DATABASE_URL_FILE. Mai da argomenti.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDb } from "@paperclipai/db";
import { createCreaTaskHandler, createSqlCreaTaskStore, startCreaTaskServer } from "./services/crea-task-service.js";

const file = process.env.PAPERCLIP_CREA_TASK_DATABASE_URL_FILE?.trim()
  || (process.env.CREDENTIALS_DIRECTORY ? join(process.env.CREDENTIALS_DIRECTORY, "crea-task-db-url") : "");
if (!file) throw new Error("manca la credenziale: LoadCredential=crea-task-db-url:... oppure PAPERCLIP_CREA_TASK_DATABASE_URL_FILE");
const url = readFileSync(file, "utf8").trim();
if (!url) throw new Error("credenziale crea-task vuota");
const port = Number(process.env.PAPERCLIP_CREA_TASK_PORT ?? "3199");
const server = await startCreaTaskServer(createCreaTaskHandler(createSqlCreaTaskStore(createDb(url))), port);
console.log(`crea-task in ascolto su 127.0.0.1:${port}`);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
