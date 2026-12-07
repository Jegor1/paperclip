-- AGE-6934 (AGE-6920): verifica.issue_verifiche è la Verifica canonica. Il server la scrive solo con la connessione
-- paperclip_crea_task; una modifica (o la prima scrittura su un task esistente) vale solo con una richiesta
-- «verification_change» approvata, collegata al task, nella stessa transazione. Lo storico registra richiedente,
-- motivo e ID dell'approvazione. Si copia anche la Verifica dei task chiusi, che la 0335 aveva lasciato fuori.
-- Rilanciabile. Se irrigidisci.sql è già stato lanciato, le tabelle sono di paperclip_verifica_owner: questa
-- migrazione va applicata da superuser (DATABASE_MIGRATION_URL), non con il ruolo dell'app.
ALTER TABLE "verifica"."issue_verifiche" ADD COLUMN IF NOT EXISTS "motivo" text;
--> statement-breakpoint
ALTER TABLE "verifica"."issue_verifiche" ADD COLUMN IF NOT EXISTS "richiesta_da_agente_id" uuid;
--> statement-breakpoint
ALTER TABLE "verifica"."issue_verifiche" ADD COLUMN IF NOT EXISTS "richiesta_da_utente_id" text;
--> statement-breakpoint
ALTER TABLE "verifica"."issue_verifiche" DROP CONSTRAINT IF EXISTS "issue_verifiche_origine_check";
--> statement-breakpoint
ALTER TABLE "verifica"."issue_verifiche" ADD CONSTRAINT "issue_verifiche_origine_check"
	CHECK ("origine" IN ('crea-task', 'creazione', 'modifica-approvata', 'migrazione-0335', 'migrazione-0336'));
--> statement-breakpoint
ALTER TABLE "verifica"."revisioni" ADD COLUMN IF NOT EXISTS "richiedente_agente_id" uuid;
--> statement-breakpoint
ALTER TABLE "verifica"."revisioni" ADD COLUMN IF NOT EXISTS "richiedente_utente_id" text;
--> statement-breakpoint
ALTER TABLE "verifica"."revisioni" ADD COLUMN IF NOT EXISTS "motivo" text;
--> statement-breakpoint
ALTER TABLE "verifica"."revisioni" ADD COLUMN IF NOT EXISTS "approvazione_id" uuid;
--> statement-breakpoint
ALTER TABLE "verifica"."revisioni" ADD COLUMN IF NOT EXISTS "versione" integer;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "revisioni_approvazione_idx" ON "verifica"."revisioni" USING btree ("approvazione_id")
	WHERE "approvazione_id" IS NOT NULL;
--> statement-breakpoint
-- Chi scrive e come:
--  - INSERT «creazione»: solo il trigger issues_verifica_alla_nascita, nella transazione che inserisce il task, con
--    il testo della sezione «## Verifica» della descrizione appena inserita (task, canonico e storico insieme);
--  - INSERT «crea-task»: non più ammesso (era la prima scrittura dalla connessione crea-task, in una transazione
--    separata da quella del task: AGE-6934, riga orfana se il task falliva dopo);
--  - INSERT o UPDATE «modifica-approvata»: solo paperclip_crea_task, con motivo e con un'approvazione
--    verification_change approvata, collegata al task, mai usata prima, la cui proposta è il testo scritto;
--  - INSERT «migrazione-0336»: solo superuser o proprietario della tabella, riga nuova, testo uguale alla sezione
--    «## Verifica» della descrizione (la migrazione copia, non inventa).
CREATE OR REPLACE FUNCTION "verifica"."proteggi_verifica"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
	privilegiato boolean;
BEGIN
	IF TG_OP = 'DELETE' THEN
		RAISE EXCEPTION 'Verifica di % non cancellabile (AGE-5536)', OLD.issue_id USING ERRCODE = 'insufficient_privilege';
	END IF;
	IF TG_OP = 'INSERT' AND NEW.origine = 'migrazione-0336' THEN
		SELECT r.rolsuper OR c.relowner = r.oid INTO privilegiato
		FROM pg_roles r, pg_class c WHERE r.rolname = current_user AND c.oid = TG_RELID;
		IF NOT coalesce(privilegiato, false) OR NOT EXISTS (
			SELECT 1 FROM public.issues i CROSS JOIN LATERAL verifica.estrai_sezione(i.description) s
			WHERE i.id = NEW.issue_id AND i.company_id = NEW.company_id AND s.testo = NEW.testo
		) THEN
			RAISE EXCEPTION 'Copia della migrazione 0336 non valida per % (AGE-6934)', NEW.issue_id
				USING ERRCODE = 'insufficient_privilege';
		END IF;
		NEW.versione := 1;
		NEW.scritta_da_db := session_user;
		NEW.aggiornata_da_db := NULL;
		NEW.aggiornata_il := NULL;
		NEW.approvazione_id := NULL;
		RETURN NEW;
	END IF;
	IF TG_OP = 'INSERT' AND NEW.origine = 'creazione' THEN
		-- Solo dal trigger di nascita (SECURITY DEFINER, gira come proprietario della tabella): il ruolo dell'app
		-- non ha INSERT e non può chiamare una funzione trigger; il testo viene dalla riga del task appena inserita.
		SELECT r.rolsuper OR c.relowner = r.oid INTO privilegiato
		FROM pg_roles r, pg_class c WHERE r.rolname = current_user AND c.oid = TG_RELID;
		IF NOT coalesce(privilegiato, false) OR pg_trigger_depth() < 2 OR NEW.approvazione_id IS NOT NULL
			OR session_user <> 'paperclip_crea_task' THEN
			RAISE EXCEPTION 'Verifica «creazione» di % ammessa solo dal trigger di nascita di un task inserito da paperclip_crea_task (AGE-6934)', NEW.issue_id
				USING ERRCODE = 'insufficient_privilege';
		END IF;
		NEW.versione := 1;
		NEW.scritta_da_db := session_user;
		NEW.scritta_il := now();
		NEW.aggiornata_da_db := NULL;
		NEW.aggiornata_il := NULL;
		RETURN NEW;
	END IF;
	IF session_user <> 'paperclip_crea_task' THEN
		RAISE EXCEPTION 'Verifica scrivibile solo da paperclip_crea_task, non da % (AGE-5536)', session_user
			USING ERRCODE = 'insufficient_privilege';
	END IF;
	IF NEW.origine = 'modifica-approvata' THEN
		IF NEW.approvazione_id IS NULL OR coalesce(btrim(NEW.motivo), '') = '' THEN
			RAISE EXCEPTION 'Modifica della Verifica di % senza approvazione o senza motivo (AGE-6934)', NEW.issue_id
				USING ERRCODE = 'insufficient_privilege';
		END IF;
		IF (TG_OP = 'UPDATE' AND NEW.approvazione_id IS NOT DISTINCT FROM OLD.approvazione_id)
			OR EXISTS (SELECT 1 FROM verifica.revisioni r WHERE r.approvazione_id = NEW.approvazione_id) THEN
			RAISE EXCEPTION 'Approvazione % già usata (AGE-6934)', NEW.approvazione_id USING ERRCODE = 'insufficient_privilege';
		END IF;
		IF NOT EXISTS (
			SELECT 1 FROM public.approvals a
			JOIN public.issue_approvals ia ON ia.approval_id = a.id AND ia.issue_id = NEW.issue_id
			WHERE a.id = NEW.approvazione_id AND a.company_id = NEW.company_id AND a.type = 'verification_change'
				AND a.status = 'approved' AND a.payload ->> 'proposta' = NEW.testo
		) THEN
			RAISE EXCEPTION 'Approvazione % non valida per la Verifica di % (AGE-6934)', NEW.approvazione_id, NEW.issue_id
				USING ERRCODE = 'insufficient_privilege';
		END IF;
	ELSIF TG_OP = 'UPDATE' THEN
		RAISE EXCEPTION 'La Verifica di % si cambia solo con una modifica approvata (AGE-6934)', NEW.issue_id
			USING ERRCODE = 'insufficient_privilege';
	ELSE
		RAISE EXCEPTION 'Una Verifica nuova nasce con il task o con una modifica approvata, non con origine % (AGE-6934)', NEW.origine
			USING ERRCODE = 'insufficient_privilege';
	END IF;
	IF TG_OP = 'INSERT' THEN
		NEW.versione := 1;
		NEW.scritta_da_db := session_user;
		NEW.scritta_il := now();
		NEW.aggiornata_da_db := NULL;
		NEW.aggiornata_il := NULL;
		RETURN NEW;
	END IF;
	IF NEW.issue_id <> OLD.issue_id OR NEW.company_id <> OLD.company_id THEN
		RAISE EXCEPTION 'Verifica: issue_id e company_id non si cambiano' USING ERRCODE = 'insufficient_privilege';
	END IF;
	NEW.versione := OLD.versione + 1;
	NEW.scritta_da_db := OLD.scritta_da_db;
	NEW.scritta_il := OLD.scritta_il;
	NEW.scritta_per_agente_id := OLD.scritta_per_agente_id;
	NEW.scritta_per_utente_id := OLD.scritta_per_utente_id;
	NEW.aggiornata_da_db := session_user;
	NEW.aggiornata_il := now();
	RETURN NEW;
END
$$;
--> statement-breakpoint
-- Lo storico della Verifica porta chi l'ha chiesta, perché e con quale approvazione, nella stessa transazione.
CREATE OR REPLACE FUNCTION "verifica"."storico_verifica"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
	INSERT INTO verifica.revisioni (issue_id, company_id, campo, operazione, prima, dopo, db_session_user, db_current_user,
		attore_dichiarato, application_name, client_addr, richiedente_agente_id, richiedente_utente_id, motivo,
		approvazione_id, versione)
	VALUES (NEW.issue_id, NEW.company_id, 'verifica', TG_OP, CASE WHEN TG_OP = 'UPDATE' THEN OLD.testo END, NEW.testo,
		session_user, current_user, nullif(current_setting('paperclip.attore', true), ''),
		nullif(current_setting('application_name', true), ''), inet_client_addr(),
		CASE WHEN NEW.origine = 'modifica-approvata' THEN NEW.richiesta_da_agente_id ELSE NEW.scritta_per_agente_id END,
		CASE WHEN NEW.origine = 'modifica-approvata' THEN NEW.richiesta_da_utente_id ELSE NEW.scritta_per_utente_id END,
		NEW.motivo, NEW.approvazione_id, NEW.versione);
	RETURN NULL;
END
$$;
--> statement-breakpoint
-- La Verifica canonica nasce con il task: stessa transazione dell'INSERT su issues, fatto dalla connessione
-- paperclip_crea_task (creazione e importazione di un'azienda). Se il task non nasce, non nasce nemmeno la
-- Verifica. Un task con una sezione «## Verifica» inserito da un'altra sessione (l'app) è rifiutato: la Verifica
-- non si scrive aggirando il servizio crea-task.
CREATE OR REPLACE FUNCTION "verifica"."verifica_alla_nascita"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
	s record;
BEGIN
	SELECT * INTO s FROM verifica.estrai_sezione(NEW.description);
	-- Una sezione vuota non diventa canonica: il task resta senza Verifica e non si chiude finché non ne ha una approvata.
	IF s.testo IS NULL OR btrim(s.testo, E' \t\r\n') = '' THEN
		RETURN NULL;
	END IF;
	IF session_user <> 'paperclip_crea_task' THEN
		RAISE EXCEPTION 'Task % con Verifica inserito da %: un task con Verifica nasce solo dal servizio crea-task (AGE-6934)',
			NEW.id, session_user USING ERRCODE = 'insufficient_privilege';
	END IF;
	INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine, scritta_per_agente_id, scritta_per_utente_id)
	VALUES (NEW.id, NEW.company_id, s.testo, 'creazione', NEW.created_by_agent_id, NEW.created_by_user_id);
	IF s.sezioni > 1 THEN
		INSERT INTO verifica.da_ricontrollare (issue_id, motivo, dettagli)
		VALUES (NEW.id, 'piu_sezioni_verifica', jsonb_build_object('sezioni', s.sezioni, 'origine', 'creazione'))
		ON CONFLICT DO NOTHING;
	END IF;
	RETURN NULL;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.issues'::regclass AND tgname = 'issues_verifica_alla_nascita') THEN
		CREATE TRIGGER "issues_verifica_alla_nascita" AFTER INSERT ON "issues"
			FOR EACH ROW EXECUTE FUNCTION "verifica"."verifica_alla_nascita"();
	END IF;
END
$$;
--> statement-breakpoint
-- Copia delle Verifiche rimaste fuori: task chiusi alla 0335 e task nati dopo la 0335 senza riga canonica.
-- Il testo è la sezione della descrizione così com'è; la descrizione non si tocca.
INSERT INTO "verifica"."issue_verifiche" ("issue_id", "company_id", "testo", "origine", "motivo", "scritta_per_agente_id",
	"scritta_per_utente_id", "scritta_il")
SELECT i."id", i."company_id", s.testo, 'migrazione-0336', 'copia dalla descrizione (migrazione 0336)',
	i."created_by_agent_id", i."created_by_user_id", i."created_at"
FROM "issues" i
CROSS JOIN LATERAL "verifica"."estrai_sezione"(i."description") s
WHERE s.testo IS NOT NULL
	AND NOT EXISTS (SELECT 1 FROM "verifica"."issue_verifiche" v WHERE v."issue_id" = i."id");
--> statement-breakpoint
-- Punto di partenza dello storico della descrizione per i task che non ce l'hanno (chiusi alla 0335, nati dopo).
INSERT INTO "verifica"."revisioni" ("issue_id", "company_id", "campo", "operazione", "prima", "dopo", "motivo")
SELECT i."id", i."company_id", 'descrizione', 'MIGRAZIONE', NULL, i."description", 'punto di partenza (migrazione 0336)'
FROM "issues" i
WHERE NOT EXISTS (
	SELECT 1 FROM "verifica"."revisioni" r WHERE r."issue_id" = i."id" AND r."campo" = 'descrizione' AND r."operazione" = 'MIGRAZIONE'
);
--> statement-breakpoint
INSERT INTO "verifica"."da_ricontrollare" ("issue_id", "motivo", "dettagli")
SELECT v."issue_id", 'descrizione_modificata_dopo_creazione', jsonb_build_object(
	'modifiche', jsonb_agg(jsonb_build_object(
		'activity_id', a."id", 'il', a."created_at", 'actor_type', a."actor_type", 'actor_id', a."actor_id",
		'agent_id', a."agent_id", 'creatore', (a."agent_id" IS NOT DISTINCT FROM i."created_by_agent_id"
			AND (a."agent_id" IS NOT NULL OR a."actor_id" IS NOT DISTINCT FROM i."created_by_user_id")))
		ORDER BY a."created_at"),
	'modificata_da_altri', bool_or(NOT (a."agent_id" IS NOT DISTINCT FROM i."created_by_agent_id"
			AND (a."agent_id" IS NOT NULL OR a."actor_id" IS NOT DISTINCT FROM i."created_by_user_id"))),
	'contenuto_modifica', 'non ricostruibile: lo storico conserva solo i primi 200 caratteri',
	'migrazione', '0336')
FROM "verifica"."issue_verifiche" v
JOIN "issues" i ON i."id" = v."issue_id"
JOIN "activity_log" a ON a."entity_type" = 'issue' AND a."entity_id" = v."issue_id"::text
	AND a."action" = 'issue.updated' AND a."details" -> '_previous' ? 'description'
	AND a."created_at" > i."created_at"
WHERE v."origine" = 'migrazione-0336'
GROUP BY v."issue_id"
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "verifica"."da_ricontrollare" ("issue_id", "motivo", "dettagli")
SELECT v."issue_id", 'piu_sezioni_verifica', jsonb_build_object('sezioni', s.sezioni, 'migrazione', '0336')
FROM "verifica"."issue_verifiche" v
JOIN "issues" i ON i."id" = v."issue_id"
CROSS JOIN LATERAL "verifica"."estrai_sezione"(i."description") s
WHERE v."origine" = 'migrazione-0336' AND s.sezioni > 1
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "verifica"."da_ricontrollare" ("issue_id", "motivo", "dettagli")
SELECT v."issue_id", 'verifica_vuota', jsonb_build_object('migrazione', '0336')
FROM "verifica"."issue_verifiche" v WHERE v."origine" = 'migrazione-0336' AND v."testo" = ''
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Permessi minimi di crea-task per la transazione unica (canonico, decisione, descrizione). Il ruolo lo crea
-- irrigidisci.sql: se non c'è ancora, i GRANT li rimette irrigidisci.sql.
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_crea_task') THEN
		GRANT USAGE ON SCHEMA verifica TO paperclip_crea_task;
		GRANT SELECT, INSERT, UPDATE ON verifica.issue_verifiche TO paperclip_crea_task;
		GRANT SELECT ON verifica.revisioni, verifica.da_ricontrollare TO paperclip_crea_task;
		GRANT USAGE ON SCHEMA public TO paperclip_crea_task;
		GRANT SELECT ON public.issues, public.agents, public.approvals, public.issue_approvals TO paperclip_crea_task;
		GRANT UPDATE ("status", "payload", "decision_note", "decided_by_user_id", "decided_at", "updated_at")
			ON public.approvals TO paperclip_crea_task;
		GRANT UPDATE ("description", "updated_at") ON public.issues TO paperclip_crea_task;
	END IF;
END
$$;
--> statement-breakpoint
-- AGE-6934 (strada B): superficie di crea-task per far nascere i task con Verifica (stessa lista di irrigidisci.sql).
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_crea_task') THEN RETURN; END IF;
	-- Lettura: elenco esplicito (niente account, verification, session, user). Il REVOKE toglie anche i GRANT
	-- concessi prima; poi si rimettono quelli del blocco sopra e quelli di questo blocco.
	REVOKE ALL ON ALL TABLES IN SCHEMA public FROM paperclip_crea_task;
	GRANT SELECT ON public.issues, public.agents, public.approvals, public.issue_approvals TO paperclip_crea_task;
	GRANT UPDATE ("status", "payload", "decision_note", "decided_by_user_id", "decided_at", "updated_at")
		ON public.approvals TO paperclip_crea_task;
	GRANT UPDATE ("description", "updated_at") ON public.issues TO paperclip_crea_task;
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
END
$$;
