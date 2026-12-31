-- AGE-5947: confine di scrittura della Verifica. Si lancia UNA volta da superuser, dopo la migrazione 0418:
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
		RAISE EXCEPTION 'manca lo schema verifica: prima la migrazione 0418';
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

-- AGE-13208: attore validato dal demone e un'approvazione per riga (stesso DDL della migrazione 0601, idempotente).
ALTER TABLE verifica.issue_verifiche ADD COLUMN IF NOT EXISTS scritta_attore_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS issue_verifiche_approvazione_uidx ON verifica.issue_verifiche (approvazione_id) WHERE approvazione_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS issue_verifiche_attore_idx ON verifica.issue_verifiche (scritta_attore_id, scritta_il);
ALTER TABLE verifica.issue_verifiche ADD COLUMN IF NOT EXISTS scritta_utente_id text;
CREATE INDEX IF NOT EXISTS issue_verifiche_utente_idx ON verifica.issue_verifiche (scritta_utente_id, scritta_il);
CREATE TABLE IF NOT EXISTS verifica.approvazioni_consumate (
  approvazione_id uuid PRIMARY KEY,
  issue_id uuid NOT NULL,
  company_id uuid NOT NULL,
  consumata_il timestamptz NOT NULL DEFAULT now()
);
INSERT INTO verifica.approvazioni_consumate (approvazione_id, issue_id, company_id)
  SELECT approvazione_id, issue_id, company_id FROM verifica.issue_verifiche
  WHERE approvazione_id IS NOT NULL
  ON CONFLICT (approvazione_id) DO NOTHING;

-- Anche un ruolo preesistente deve rispettare il confine. Non si azzera la password:
-- la rotazione avviene separatamente con password-crea-task.sh.
ALTER ROLE paperclip_verifica_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE paperclip_crea_task LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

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
	-- Le sequenze OWNED BY passano insieme alla tabella: ALTER SEQUENCE OWNER separato è rifiutato.
	FOR r IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'verifica'::regnamespace AND c.relkind = 'r' LOOP
		EXECUTE format('ALTER TABLE verifica.%I OWNER TO paperclip_verifica_owner', r.relname);
	END LOOP;
	FOR r IN SELECT p.oid::regprocedure AS firma FROM pg_proc p WHERE p.pronamespace = 'verifica'::regnamespace
		AND p.prorettype <> 'event_trigger'::regtype AND p.proname <> 'stato_confine' LOOP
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
	EXECUTE format('REVOKE ALL ON SCHEMA verifica FROM %I', app);
	EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA verifica FROM %I', app);
	EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA verifica FROM %I', app);
	EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA verifica FROM %I', app);
	EXECUTE format('GRANT USAGE ON SCHEMA verifica TO %I', app);
	EXECUTE format('GRANT SELECT ON verifica.issue_verifiche, verifica.revisioni, verifica.da_ricontrollare, verifica.approvazioni_consumate TO %I', app);
	EXECUTE format('GRANT EXECUTE ON FUNCTION verifica.estrai_sezione(text) TO %I', app);
	EXECUTE format('GRANT CONNECT ON DATABASE %I TO paperclip_crea_task', current_database());
END
$$;

REVOKE ALL ON SCHEMA verifica FROM paperclip_crea_task;
REVOKE ALL ON ALL TABLES IN SCHEMA verifica FROM paperclip_crea_task;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA verifica FROM paperclip_crea_task;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA verifica FROM paperclip_crea_task;

GRANT USAGE ON SCHEMA verifica TO paperclip_crea_task;
GRANT SELECT, INSERT, UPDATE ON verifica.issue_verifiche TO paperclip_crea_task;
GRANT SELECT, INSERT ON verifica.approvazioni_consumate TO paperclip_crea_task;
GRANT SELECT ON verifica.revisioni, verifica.da_ricontrollare TO paperclip_crea_task;
GRANT EXECUTE ON FUNCTION verifica.estrai_sezione(text) TO paperclip_crea_task;
GRANT USAGE ON SCHEMA public TO paperclip_crea_task;
GRANT SELECT ON public.issues, public.agents, public.approvals, public.issue_approvals TO paperclip_crea_task;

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
		(t.tgrelid = to_regclass('public.issues') AND t.tgname IN ('issues_storico_descrizione_insert', 'issues_storico_descrizione_update'))
		OR (t.tgrelid = to_regclass('verifica.issue_verifiche') AND t.tgname IN ('issue_verifiche_scrittura', 'issue_verifiche_storico', 'issue_verifiche_niente_truncate'))
		OR (t.tgrelid = to_regclass('verifica.revisioni') AND t.tgname IN ('revisioni_immutabili', 'revisioni_niente_truncate')));
	IF attivi <> 7 THEN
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
	SELECT 'schema e oggetti della Verifica del proprietario senza login',
		(SELECT n.nspowner = o.oid FROM pg_namespace n WHERE n.nspname = 'verifica')
		AND (SELECT NOT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole FROM pg_roles WHERE rolname = 'paperclip_verifica_owner')
		AND (SELECT bool_and(c.relowner = o.oid) FROM pg_class c WHERE c.relnamespace = 'verifica'::regnamespace AND c.relkind IN ('r', 'S'))
		AND (SELECT bool_and(p.proowner = o.oid) FROM pg_proc p WHERE p.pronamespace = 'verifica'::regnamespace
			AND p.prorettype <> 'event_trigger'::regtype AND p.proname <> 'stato_confine'),
		'paperclip_verifica_owner'
	FROM pg_roles o WHERE o.rolname = 'paperclip_verifica_owner'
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
	SELECT 'app legge ma non scrive le tabelle della Verifica',
		has_schema_privilege(p_app_role, 'verifica', 'USAGE')
		AND NOT has_schema_privilege(p_app_role, 'verifica', 'CREATE')
		AND (SELECT bool_and(has_table_privilege(p_app_role, c.oid, 'SELECT')
			AND NOT has_table_privilege(p_app_role, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE'))
			FROM pg_class c WHERE c.relnamespace = 'verifica'::regnamespace AND c.relkind = 'r'), ''
	UNION ALL
	SELECT 'tabelle della Verifica non dell''app',
		bool_and(c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = p_app_role)), string_agg(c.relname || '=' || pg_get_userbyid(c.relowner), ' ')
	FROM pg_class c WHERE c.relnamespace = 'verifica'::regnamespace AND c.relkind = 'r'
	UNION ALL
	SELECT 'crea-task senza privilegi amministrativi',
		NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
		AND rolcanlogin AND NOT rolinherit, ''
	FROM pg_roles WHERE rolname = 'paperclip_crea_task'
	UNION ALL
	SELECT 'crea-task può scrivere la Verifica',
		has_table_privilege('paperclip_crea_task', 'verifica.issue_verifiche', 'INSERT')
		AND has_table_privilege('paperclip_crea_task', 'verifica.issue_verifiche', 'UPDATE')
		AND NOT has_table_privilege('paperclip_crea_task', 'verifica.issue_verifiche', 'DELETE, TRUNCATE'), ''
	UNION ALL
	SELECT 'guardia sui trigger attiva', EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtname = 'verifica_guardia_trigger' AND evtenabled <> 'D'), ''
	UNION ALL
	SELECT 'crea-task ha una password SCRAM (password-crea-task.sh)', coalesce(rolpassword LIKE 'SCRAM-SHA-256$%', false), ''
	FROM pg_authid WHERE rolname = 'paperclip_crea_task'
$$;
DO $$ BEGIN EXECUTE format('ALTER FUNCTION verifica.stato_confine(name) OWNER TO %I', current_user); END $$;
REVOKE ALL ON FUNCTION verifica.stato_confine(name) FROM PUBLIC;
SELECT format('GRANT EXECUTE ON FUNCTION verifica.stato_confine(name) TO %I', :'app_role') \gexec

SELECT * FROM verifica.stato_confine(:'app_role');
