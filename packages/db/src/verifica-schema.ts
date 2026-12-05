// AGE-6934: tabelle dello schema «verifica» (migrazioni 0335 e 0336, SQL scritto a mano). Stanno fuori da schema/
// perché drizzle-kit non deve generarle: trigger, permessi e proprietario sono nella migrazione e in
// verifica/irrigidisci.sql. Il ruolo dell'app le legge soltanto; scrive solo la sessione paperclip_crea_task.
import { bigint, bigserial, inet, integer, jsonb, pgSchema, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const verificaSchema = pgSchema("verifica");

export const issueVerifiche = verificaSchema.table("issue_verifiche", {
  issueId: uuid("issue_id").primaryKey(),
  companyId: uuid("company_id").notNull(),
  testo: text("testo").notNull(),
  versione: integer("versione").notNull().default(1),
  origine: text("origine").$type<"crea-task" | "creazione" | "modifica-approvata" | "migrazione-0335" | "migrazione-0336">().notNull(),
  scrittaPerAgenteId: uuid("scritta_per_agente_id"),
  scrittaPerUtenteId: text("scritta_per_utente_id"),
  scrittaDaDb: text("scritta_da_db"),
  scrittaIl: timestamp("scritta_il", { withTimezone: true }),
  aggiornataDaDb: text("aggiornata_da_db"),
  aggiornataIl: timestamp("aggiornata_il", { withTimezone: true }),
  approvazioneId: uuid("approvazione_id"),
  motivo: text("motivo"),
  richiestaDaAgenteId: uuid("richiesta_da_agente_id"),
  richiestaDaUtenteId: text("richiesta_da_utente_id"),
});

export const verificaRevisioni = verificaSchema.table("revisioni", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  issueId: uuid("issue_id").notNull(),
  companyId: uuid("company_id"),
  campo: text("campo").$type<"descrizione" | "verifica">().notNull(),
  operazione: text("operazione").$type<"INSERT" | "UPDATE" | "DELETE" | "MIGRAZIONE">().notNull(),
  prima: text("prima"),
  dopo: text("dopo"),
  dbSessionUser: text("db_session_user").notNull(),
  dbCurrentUser: text("db_current_user").notNull(),
  attoreDichiarato: text("attore_dichiarato"),
  applicationName: text("application_name"),
  clientAddr: inet("client_addr"),
  txid: bigint("txid", { mode: "number" }).notNull(),
  registrataIl: timestamp("registrata_il", { withTimezone: true }).notNull(),
  richiedenteAgenteId: uuid("richiedente_agente_id"),
  richiedenteUtenteId: text("richiedente_utente_id"),
  motivo: text("motivo"),
  approvazioneId: uuid("approvazione_id"),
  versione: integer("versione"),
});

export const verificaDaRicontrollare = verificaSchema.table(
  "da_ricontrollare",
  {
    issueId: uuid("issue_id").notNull(),
    motivo: text("motivo").notNull(),
    dettagli: jsonb("dettagli").$type<Record<string, unknown>>().notNull(),
    segnalatoIl: timestamp("segnalato_il", { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ name: "da_ricontrollare_pk", columns: [table.issueId, table.motivo] })],
);
