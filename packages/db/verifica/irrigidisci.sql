-- AGE-5947: confine di scrittura della Verifica. Si lancia UNA volta da superuser, dopo la migrazione 0335:
--   psql -v ON_ERROR_STOP=1 -v app_role=<ruolo dell'app> [-v declassa_app=1] -f irrigidisci.sql
-- Rilanciarlo è innocuo. Il login paperclip_crea_task nasce senza password (non può entrare): la password si mette
-- dopo con password-crea-task.sh, mai negli argomenti di un comando. Alla fine stampa verifica.stato_confine().
\set ON_ERROR_STOP 1
\if :{?declassa_app}
\else
\set declassa_app 0
\endif

SELECT set_config('verifica.app_role', :'app_role', false),
       set_config('verifica.declassa_app', :'declassa_app', false);

DO $$
BEGIN
	IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
		RAISE EXCEPTION 'irrigidisci.sql va lanciato da superuser, non da %', current_user;
	END IF;
	IF to_regnamespace('verifica') IS NULL THEN
		RAISE EXCEPTION 'manca lo schema verifica: prima la migrazione 0335';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_setting('verifica.app_role')) THEN
		RAISE EXCEPTION 'ruolo dell''app % inesistente', current_setting('verifica.app_role');
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_verifica_owner') THEN
		CREATE ROLE paperclip_verifica_owner NOLOGIN NOINHERIT;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_crea_task') THEN
		CREATE ROLE paperclip_crea_task LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
			CONNECTION LIMIT 10 PASSWORD NULL;
	END IF;
END
$$;

-- Nessun altro ruolo è membro di crea-task o del proprietario: SET ROLE verso di loro non è possibile.
DO $$
DECLARE r record;
BEGIN
	FOR r IN
		SELECT m.rolname AS membro, g.rolname AS gruppo
		FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
		WHERE g.rolname IN ('paperclip_crea_task', 'paperclip_verifica_owner') AND NOT m.rolsuper
	LOOP
		EXECUTE format('REVOKE %I FROM %I CASCADE', r.gruppo, r.membro);
	END LOOP;
END
$$;

-- Schema, tabelle, sequenze e funzioni passano a un proprietario senza login.
DO $$
DECLARE r record;
BEGIN
	EXECUTE 'ALTER SCHEMA verifica OWNER TO paperclip_verifica_owner';
	FOR r IN SELECT c.relname, c.relkind FROM pg_class c WHERE c.relnamespace = 'verifica'::regnamespace AND c.relkind IN ('r', 'S')
		-- le sequenze di una colonna (bigserial) seguono la tabella: cambiarle a parte è un errore
		AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i')) LOOP
		EXECUTE format('ALTER %s verifica.%I OWNER TO paperclip_verifica_owner',
			CASE r.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.relname);
	END LOOP;
	FOR r IN SELECT p.oid::regprocedure AS firma FROM pg_proc p WHERE p.pronamespace = 'verifica'::regnamespace AND p.prorettype <> 'event_trigger'::regtype LOOP
		EXECUTE format('ALTER FUNCTION %s OWNER TO paperclip_verifica_owner', r.firma);
	END LOOP;
END
$$;

REVOKE ALL ON SCHEMA verifica FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA verifica FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA verifica FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA verifica FROM PUBLIC;

DO $$
DECLARE app text := current_setting('verifica.app_role');
BEGIN
	EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA verifica FROM %I', app);
	EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA verifica FROM %I', app);
	EXECUTE format('GRANT USAGE ON SCHEMA verifica TO %I', app);
	EXECUTE format('GRANT SELECT ON verifica.issue_verifiche, verifica.revisioni, verifica.da_ricontrollare TO %I', app);
	EXECUTE format('GRANT EXECUTE ON FUNCTION verifica.estrai_sezione(text) TO %I', app);
	EXECUTE format('GRANT CONNECT ON DATABASE %I TO paperclip_crea_task', current_database());
END
$$;

GRANT USAGE ON SCHEMA verifica TO paperclip_crea_task;
GRANT SELECT, INSERT, UPDATE ON verifica.issue_verifiche TO paperclip_crea_task;
GRANT SELECT ON verifica.revisioni, verifica.da_ricontrollare TO paperclip_crea_task;
GRANT EXECUTE ON FUNCTION verifica.estrai_sezione(text) TO paperclip_crea_task;
-- AGE-6934: prima si toglie tutto su public (anche il vecchio GRANT di lettura per nome), poi l'elenco esplicito.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM paperclip_crea_task;
GRANT USAGE ON SCHEMA public TO paperclip_crea_task;
GRANT SELECT ON public.issues, public.agents, public.approvals, public.issue_approvals TO paperclip_crea_task;
-- AGE-6934: nella stessa transazione crea-task chiude la richiesta approvata e riallinea la descrizione.
GRANT UPDATE (status, payload, decision_note, decided_by_user_id, decided_at, updated_at) ON public.approvals TO paperclip_crea_task;
GRANT UPDATE (description, updated_at) ON public.issues TO paperclip_crea_task;
-- AGE-6934 (strada B): un task con Verifica nasce dalla connessione crea-task, nella transazione di issueService.create
-- o di importIssues con tutte le righe collegate. Lettura: elenco esplicito (CREA_TASK_SELECT_TABLES), niente
-- account, verification, session, user. Scrittura: solo le tabelle che quella transazione tocca; nessun DELETE di task, nessun UPDATE di altre
-- colonne di issues.
GRANT SELECT ON public.activity_log, public.chat_task_handoffs, public.companies, public.company_memberships,
	public.document_revisions, public.documents, public.dot_agent_bindings, public.execution_workspaces,
	public.fast_response_requests, public.goals, public.heartbeat_runs, public.instance_settings,
	public.issue_access_grants, public.issue_attachments, public.issue_comments, public.issue_documents,
	public.issue_labels, public.issue_relations, public.issue_watchdogs, public.labels, public.project_access_members,
	public.project_workspaces, public.projects TO paperclip_crea_task;
GRANT INSERT ON public.issues, public.issue_attachments, public.issue_access_grants, public.activity_log,
	public.chat_task_handoffs, public.issue_watchdogs, public.issue_labels, public.issue_relations, public.documents,
	public.document_revisions, public.issue_documents, public.projects, public.project_access_members,
	public.fast_response_requests, public.instance_settings TO paperclip_crea_task;
GRANT SELECT, INSERT, DELETE ON public.issue_create_idempotency_keys TO paperclip_crea_task;
GRANT DELETE ON public.issue_labels, public.issue_relations TO paperclip_crea_task;
GRANT UPDATE ON public.issue_watchdogs, public.documents, public.instance_settings TO paperclip_crea_task;
GRANT UPDATE (issue_counter, updated_at) ON public.companies TO paperclip_crea_task;
GRANT UPDATE (metadata) ON public.execution_workspaces TO paperclip_crea_task;
GRANT UPDATE (updated_at) ON public.dot_agent_bindings TO paperclip_crea_task;

-- Il ruolo dell'app non deve poter scavalcare permessi e trigger. Da superuser lo fa tutto: si declassa
-- solo con -v declassa_app=1 e solo se resta un altro superuser con login.
DO $$
DECLARE app text := current_setting('verifica.app_role');
BEGIN
	IF (SELECT rolsuper OR rolcreaterole OR rolbypassrls FROM pg_roles WHERE rolname = app) THEN
		IF current_setting('verifica.declassa_app') <> '1' THEN
			RAISE WARNING 'il ruolo % è superuser o ha CREATEROLE/BYPASSRLS: confine NON attivo finché non si declassa (-v declassa_app=1)', app;
		ELSIF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolsuper AND rolcanlogin AND rolname <> app) THEN
			RAISE EXCEPTION 'non declasso %: è l''unico superuser con login. Prima crearne un altro per l''amministrazione', app;
		ELSE
			EXECUTE format('ALTER ROLE %I NOSUPERUSER NOCREATEROLE NOBYPASSRLS', app);
		END IF;
	END IF;
END
$$;

-- Guardia: nessun comando DDL può togliere, disattivare o mettere in modo replica i trigger di protezione.
CREATE OR REPLACE FUNCTION verifica.guardia_trigger() RETURNS event_trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE attivi integer;
BEGIN
	SELECT count(*) INTO attivi
	FROM pg_trigger t
	WHERE t.tgenabled IN ('O', 'A') AND (
		(t.tgrelid = to_regclass('public.issues') AND t.tgname IN ('issues_storico_descrizione_insert', 'issues_storico_descrizione_update',
			'issues_verifica_alla_nascita'))
		OR (t.tgrelid = to_regclass('verifica.issue_verifiche') AND t.tgname IN ('issue_verifiche_scrittura', 'issue_verifiche_storico', 'issue_verifiche_niente_truncate'))
		OR (t.tgrelid = to_regclass('verifica.revisioni') AND t.tgname IN ('revisioni_immutabili', 'revisioni_niente_truncate')));
	IF attivi <> 8 THEN
		RAISE EXCEPTION 'I trigger della Verifica non si tolgono né si disattivano (AGE-5536): comando annullato'
			USING ERRCODE = 'insufficient_privilege';
	END IF;
END
$$;
REVOKE ALL ON FUNCTION verifica.guardia_trigger() FROM PUBLIC;
DROP EVENT TRIGGER IF EXISTS verifica_guardia_trigger;
CREATE EVENT TRIGGER verifica_guardia_trigger ON ddl_command_end EXECUTE FUNCTION verifica.guardia_trigger();

-- Stato del confine, leggibile dall'app (per avvisare all'avvio) e da chi controlla.
CREATE OR REPLACE FUNCTION verifica.stato_confine(p_app_role name)
RETURNS TABLE (controllo text, ok boolean, dettaglio text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
	SELECT 'app senza superuser/CREATEROLE/BYPASSRLS', NOT (rolsuper OR rolcreaterole OR rolbypassrls),
		format('superuser=%s createrole=%s bypassrls=%s', rolsuper, rolcreaterole, rolbypassrls)
	FROM pg_roles WHERE rolname = p_app_role
	UNION ALL
	SELECT 'app non membro di crea-task o del proprietario',
		NOT pg_has_role(p_app_role, 'paperclip_crea_task', 'USAGE') AND NOT pg_has_role(p_app_role, 'paperclip_verifica_owner', 'USAGE')
		AND NOT pg_has_role(p_app_role, 'paperclip_crea_task', 'SET') AND NOT pg_has_role(p_app_role, 'paperclip_verifica_owner', 'SET'), ''
	UNION ALL
	SELECT 'app senza INSERT/UPDATE/DELETE sulla Verifica',
		NOT (has_table_privilege(p_app_role, 'verifica.issue_verifiche', 'INSERT')
			OR has_table_privilege(p_app_role, 'verifica.issue_verifiche', 'UPDATE')
			OR has_table_privilege(p_app_role, 'verifica.issue_verifiche', 'DELETE')
			OR has_table_privilege(p_app_role, 'verifica.revisioni', 'INSERT')), ''
	UNION ALL
	SELECT 'tabelle della Verifica non dell''app',
		bool_and(c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = p_app_role)), string_agg(c.relname || '=' || pg_get_userbyid(c.relowner), ' ')
	FROM pg_class c WHERE c.relnamespace = 'verifica'::regnamespace AND c.relkind = 'r'
	UNION ALL
	SELECT 'crea-task può scrivere la Verifica',
		has_table_privilege('paperclip_crea_task', 'verifica.issue_verifiche', 'INSERT')
		AND has_table_privilege('paperclip_crea_task', 'verifica.issue_verifiche', 'UPDATE'), ''
	UNION ALL
	SELECT 'crea-task può chiudere la richiesta e riallineare la descrizione (AGE-6934)',
		has_column_privilege('paperclip_crea_task', 'public.approvals', 'status', 'UPDATE')
		AND has_column_privilege('paperclip_crea_task', 'public.issues', 'description', 'UPDATE'), ''
	UNION ALL
	SELECT 'crea-task può far nascere un task con la sua Verifica (strada B, AGE-6934)',
		has_table_privilege('paperclip_crea_task', 'public.issues', 'INSERT'), ''
	UNION ALL
	SELECT 'crea-task senza altri permessi di scrittura',
		NOT (has_table_privilege('paperclip_crea_task', 'public.issues', 'DELETE')
			OR has_column_privilege('paperclip_crea_task', 'public.issues', 'status', 'UPDATE')
			OR has_table_privilege('paperclip_crea_task', 'public.approvals', 'INSERT')
			OR has_table_privilege('paperclip_crea_task', 'verifica.issue_verifiche', 'DELETE')
			OR has_table_privilege('paperclip_crea_task', 'verifica.revisioni', 'INSERT')), ''
	UNION ALL
	-- AGE-6934: ogni privilegio di crea-task su public e verifica deve stare nell'elenco dei GRANT qui sopra
	-- (stesso elenco di CREA_TASK_GRANTS). Il dettaglio nomina i privilegi in più: tabella:PRIVILEGIO o tabella.colonna:UPDATE.
	SELECT 'crea-task solo con i permessi dell''elenco (AGE-6934)', count(*) = 0, coalesce(string_agg(x.voce, ' ' ORDER BY x.voce), '')
	FROM (
		SELECT CASE WHEN n.nspname = 'public' THEN '' ELSE n.nspname || '.' END || c.relname || ':' || p.priv AS voce,
			n.nspname || '.' || c.relname AS tabella, p.priv
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(priv)
		WHERE n.nspname IN ('public', 'verifica') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
			AND has_table_privilege('paperclip_crea_task', c.oid, p.priv)
		UNION ALL
		SELECT CASE WHEN n.nspname = 'public' THEN '' ELSE n.nspname || '.' END || c.relname || '.' || a.attname || ':UPDATE',
			n.nspname || '.' || c.relname || '.' || a.attname, 'UPDATE'
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
		WHERE n.nspname IN ('public', 'verifica') AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
			AND NOT has_table_privilege('paperclip_crea_task', c.oid, 'UPDATE')
			AND has_column_privilege('paperclip_crea_task', c.oid, a.attnum, 'UPDATE')
	) x
	WHERE (x.tabella, x.priv) NOT IN (
		SELECT 'public.' || t, 'SELECT' FROM unnest(ARRAY['issues', 'agents', 'approvals', 'issue_approvals',
			'issue_create_idempotency_keys', 'activity_log', 'chat_task_handoffs', 'companies', 'company_memberships',
			'document_revisions', 'documents', 'dot_agent_bindings', 'execution_workspaces', 'fast_response_requests', 'goals',
			'heartbeat_runs', 'instance_settings', 'issue_access_grants', 'issue_attachments', 'issue_comments',
			'issue_documents', 'issue_labels', 'issue_relations', 'issue_watchdogs', 'labels', 'project_access_members',
			'project_workspaces', 'projects']) t
		UNION ALL SELECT 'public.' || t, 'INSERT' FROM unnest(ARRAY['issues', 'issue_attachments', 'issue_access_grants',
			'activity_log', 'chat_task_handoffs', 'issue_watchdogs', 'issue_labels', 'issue_relations', 'documents',
			'document_revisions', 'issue_documents', 'projects', 'project_access_members', 'fast_response_requests',
			'instance_settings', 'issue_create_idempotency_keys']) t
		UNION ALL SELECT 'public.' || t, 'DELETE' FROM unnest(ARRAY['issue_create_idempotency_keys', 'issue_labels', 'issue_relations']) t
		UNION ALL SELECT 'public.' || t, 'UPDATE' FROM unnest(ARRAY['issue_watchdogs', 'documents', 'instance_settings',
			'approvals.status', 'approvals.payload', 'approvals.decision_note', 'approvals.decided_by_user_id',
			'approvals.decided_at', 'approvals.updated_at', 'issues.description', 'issues.updated_at',
			'companies.issue_counter', 'companies.updated_at', 'execution_workspaces.metadata', 'dot_agent_bindings.updated_at']) t
		UNION ALL SELECT 'verifica.issue_verifiche', unnest(ARRAY['SELECT', 'INSERT', 'UPDATE'])
		UNION ALL SELECT 'verifica.' || t, 'SELECT' FROM unnest(ARRAY['revisioni', 'da_ricontrollare']) t
	)
	UNION ALL
	SELECT 'la Verifica nasce con il task (trigger issues_verifica_alla_nascita, AGE-6934)',
		EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.issues'::regclass AND tgname = 'issues_verifica_alla_nascita'
			AND tgenabled IN ('O', 'A')), ''
	UNION ALL
	SELECT 'guardia sui trigger attiva', EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtname = 'verifica_guardia_trigger' AND evtenabled <> 'D'), ''
	UNION ALL
	SELECT 'crea-task ha una password SCRAM (password-crea-task.sh)', coalesce(rolpassword LIKE 'SCRAM-SHA-256$%', false), ''
	FROM pg_authid WHERE rolname = 'paperclip_crea_task'
$$;
REVOKE ALL ON FUNCTION verifica.stato_confine(name) FROM PUBLIC;
SELECT format('GRANT EXECUTE ON FUNCTION verifica.stato_confine(name) TO %I', :'app_role') \gexec

SELECT * FROM verifica.stato_confine(:'app_role');
