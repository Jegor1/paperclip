// AGE-6934: ruolo paperclip_crea_task e confine della Verifica senza psql, per Postgres embedded (sviluppo e test).
// In produzione il confine lo mette IT con verifica/irrigidisci.sql: i GRANT qui sotto sono gli stessi e vanno
// tenuti allineati.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import postgres from "postgres";

export const CREA_TASK_ROLE = "paperclip_crea_task";
export const VERIFICA_OWNER_ROLE = "paperclip_verifica_owner";

/** Verifier SCRAM-SHA-256 di una password: al DB (e ai suoi log) arriva l'hash, mai il testo in chiaro. */
export function scramSha256Verifier(password: string, iterations = 4096): string {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password.normalize("NFKC"), salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** Stringa di connessione dello stesso DB con l'utente crea-task. */
export function creaTaskConnectionString(baseUrl: string, password: string): string {
  const url = new URL(baseUrl);
  url.username = CREA_TASK_ROLE;
  url.password = password;
  return url.toString();
}

/**
 * Crea (o aggiorna) il login paperclip_crea_task e gli dà i permessi minimi della transazione unica:
 * scrive il canonico, chiude la richiesta approvata, riallinea la descrizione. Da superuser.
 */
export async function ensureCreaTaskRole(adminUrl: string, password: string): Promise<void> {
  const sql = postgres(adminUrl, { max: 1, onnotice: () => {} });
  try {
    const verifier = scramSha256Verifier(password);
    const [{ exists }] = await sql<{ exists: boolean }[]>`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${CREA_TASK_ROLE}) AS exists`;
    await sql.unsafe(
      `${exists ? "ALTER" : "CREATE"} ROLE ${CREA_TASK_ROLE} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${verifier}'`,
    );
    const [{ db }] = await sql<{ db: string }[]>`SELECT current_database() AS db`;
    await sql.unsafe(`GRANT CONNECT ON DATABASE "${db.replace(/"/g, '""')}" TO ${CREA_TASK_ROLE}`);
    for (const statement of CREA_TASK_GRANTS) await sql.unsafe(statement);
  } finally {
    await sql.end();
  }
}

/**
 * AGE-6934: tabelle di public che crea-task legge per far nascere un task con Verifica (create, importIssues, route
 * POST, dot-runner), oltre a issues, agents, approvals, issue_approvals e issue_create_idempotency_keys concesse a
 * parte. Elenco esplicito, non un filtro sul nome: niente account, verification, session, user o altre tabelle con
 * credenziali. Stesso elenco in 0336 e in verifica/irrigidisci.sql (il test lo controlla).
 */
export const CREA_TASK_SELECT_TABLES = [
  "activity_log",
  "chat_task_handoffs",
  "companies",
  "company_memberships",
  "document_revisions",
  "documents",
  "dot_agent_bindings",
  "execution_workspaces",
  "fast_response_requests",
  "goals",
  "heartbeat_runs",
  "instance_settings",
  "issue_access_grants",
  "issue_attachments",
  "issue_comments",
  "issue_documents",
  "issue_labels",
  "issue_relations",
  "issue_watchdogs",
  "labels",
  "project_access_members",
  "project_workspaces",
  "projects",
] as const;

export const CREA_TASK_GRANTS = [
  // Toglie prima ciò che un provisioning precedente aveva concesso (anche il vecchio GRANT per nome); poi solo l'elenco.
  `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${CREA_TASK_ROLE}`,
  `GRANT USAGE ON SCHEMA verifica TO ${CREA_TASK_ROLE}`,
  `GRANT SELECT, INSERT, UPDATE ON verifica.issue_verifiche TO ${CREA_TASK_ROLE}`,
  `GRANT SELECT ON verifica.revisioni, verifica.da_ricontrollare TO ${CREA_TASK_ROLE}`,
  `GRANT EXECUTE ON FUNCTION verifica.estrai_sezione(text) TO ${CREA_TASK_ROLE}`,
  `GRANT USAGE ON SCHEMA public TO ${CREA_TASK_ROLE}`,
  `GRANT SELECT ON public.issues, public.agents, public.approvals, public.issue_approvals TO ${CREA_TASK_ROLE}`,
  `GRANT UPDATE (status, payload, decision_note, decided_by_user_id, decided_at, updated_at) ON public.approvals TO ${CREA_TASK_ROLE}`,
  `GRANT UPDATE (description, updated_at) ON public.issues TO ${CREA_TASK_ROLE}`,
  `GRANT SELECT ON ${CREA_TASK_SELECT_TABLES.map((t) => `public.${t}`).join(", ")} TO ${CREA_TASK_ROLE}`,
  `GRANT INSERT ON public.issues, public.issue_attachments, public.issue_access_grants, public.activity_log,
    public.chat_task_handoffs, public.issue_watchdogs, public.issue_labels, public.issue_relations, public.documents,
    public.document_revisions, public.issue_documents, public.projects, public.project_access_members,
    public.fast_response_requests, public.instance_settings TO ${CREA_TASK_ROLE}`,
  `GRANT SELECT, INSERT, DELETE ON public.issue_create_idempotency_keys TO ${CREA_TASK_ROLE}`,
  `GRANT DELETE ON public.issue_labels, public.issue_relations TO ${CREA_TASK_ROLE}`,
  `GRANT UPDATE ON public.issue_watchdogs, public.documents, public.instance_settings TO ${CREA_TASK_ROLE}`,
  `GRANT UPDATE (issue_counter, updated_at) ON public.companies TO ${CREA_TASK_ROLE}`,
  `GRANT UPDATE (metadata) ON public.execution_workspaces TO ${CREA_TASK_ROLE}`,
  `GRANT UPDATE (updated_at) ON public.dot_agent_bindings TO ${CREA_TASK_ROLE}`,
];

/**
 * Confine completo come irrigidisci.sql (senza la guardia sui trigger): schema e tabelle a un proprietario senza
 * login, il ruolo dell'app solo in lettura. Serve ai test con un ruolo dell'app non superuser. Da superuser.
 */
export async function applyVerificaBoundary(adminUrl: string, appRole: string): Promise<void> {
  const sql = postgres(adminUrl, { max: 1, onnotice: () => {} });
  const app = `"${appRole.replace(/"/g, '""')}"`;
  try {
    await sql.unsafe(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${VERIFICA_OWNER_ROLE}') THEN
        CREATE ROLE ${VERIFICA_OWNER_ROLE} NOLOGIN NOINHERIT;
      END IF;
    END $$`);
    await sql.unsafe(`DO $$ DECLARE r record; BEGIN
      EXECUTE 'ALTER SCHEMA verifica OWNER TO ${VERIFICA_OWNER_ROLE}';
      FOR r IN SELECT c.relname, c.relkind FROM pg_class c WHERE c.relnamespace = 'verifica'::regnamespace AND c.relkind IN ('r', 'S')
        -- le sequenze di una colonna (bigserial) seguono la tabella: cambiarle a parte è un errore
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i')) LOOP
        EXECUTE format('ALTER %s verifica.%I OWNER TO ${VERIFICA_OWNER_ROLE}', CASE r.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.relname);
      END LOOP;
      FOR r IN SELECT p.oid::regprocedure AS firma FROM pg_proc p WHERE p.pronamespace = 'verifica'::regnamespace AND p.prorettype <> 'event_trigger'::regtype LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO ${VERIFICA_OWNER_ROLE}', r.firma);
      END LOOP;
    END $$`);
    for (const statement of [
      "REVOKE ALL ON ALL TABLES IN SCHEMA verifica FROM PUBLIC",
      "REVOKE ALL ON ALL SEQUENCES IN SCHEMA verifica FROM PUBLIC",
      `REVOKE ALL ON ALL TABLES IN SCHEMA verifica FROM ${app}`,
      `REVOKE ALL ON ALL SEQUENCES IN SCHEMA verifica FROM ${app}`,
      `GRANT USAGE ON SCHEMA verifica TO ${app}`,
      `GRANT SELECT ON verifica.issue_verifiche, verifica.revisioni, verifica.da_ricontrollare TO ${app}`,
      `GRANT EXECUTE ON FUNCTION verifica.estrai_sezione(text) TO ${app}`,
    ]) {
      await sql.unsafe(statement);
    }
  } finally {
    await sql.end();
  }
}
