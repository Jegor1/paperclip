-- AGE-5947 (AGE-5536): la Verifica dei task esce dalla descrizione modificabile e va nello schema «verifica».
-- Scrivere o cambiare una Verifica è permesso solo alla sessione Postgres «paperclip_crea_task»: lo controlla
-- il trigger su session_user, che il chiamante non può cambiare (SET ROLE e variabili di sessione non contano).
-- Ogni modifica di descrizione e Verifica resta in verifica.revisioni con il testo intero di prima e di dopo.
-- I permessi definitivi (proprietario dedicato, login di crea-task, guardia sui trigger) li mette
-- packages/db/verifica/irrigidisci.sql, da superuser: questa migrazione gira con il ruolo dell'app.
CREATE SCHEMA IF NOT EXISTS "verifica";
--> statement-breakpoint
REVOKE ALL ON SCHEMA "verifica" FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE "verifica"."issue_verifiche" (
	"issue_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"testo" text NOT NULL,
	"versione" integer DEFAULT 1 NOT NULL,
	"origine" text NOT NULL,
	"scritta_per_agente_id" uuid,
	"scritta_per_utente_id" text,
	"scritta_da_db" name DEFAULT session_user NOT NULL,
	"scritta_il" timestamp with time zone DEFAULT now() NOT NULL,
	"aggiornata_da_db" name,
	"aggiornata_il" timestamp with time zone,
	"approvazione_id" uuid,
	CONSTRAINT "issue_verifiche_origine_check" CHECK ("origine" IN ('crea-task', 'modifica-approvata', 'migrazione-0335'))
);
--> statement-breakpoint
CREATE TABLE "verifica"."revisioni" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"issue_id" uuid NOT NULL,
	"company_id" uuid,
	"campo" text NOT NULL,
	"operazione" text NOT NULL,
	"prima" text,
	"dopo" text,
	"db_session_user" name DEFAULT session_user NOT NULL,
	"db_current_user" name DEFAULT current_user NOT NULL,
	"attore_dichiarato" text,
	"application_name" text,
	"client_addr" inet,
	"txid" bigint DEFAULT txid_current() NOT NULL,
	"registrata_il" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "revisioni_campo_check" CHECK ("campo" IN ('descrizione', 'verifica')),
	CONSTRAINT "revisioni_operazione_check" CHECK ("operazione" IN ('INSERT', 'UPDATE', 'DELETE', 'MIGRAZIONE'))
);
--> statement-breakpoint
CREATE INDEX "revisioni_issue_idx" ON "verifica"."revisioni" USING btree ("issue_id", "registrata_il");
--> statement-breakpoint
CREATE TABLE "verifica"."da_ricontrollare" (
	"issue_id" uuid NOT NULL,
	"motivo" text NOT NULL,
	"dettagli" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"segnalato_il" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "da_ricontrollare_pk" PRIMARY KEY ("issue_id", "motivo"),
	CONSTRAINT "da_ricontrollare_motivo_check" CHECK ("motivo" IN ('descrizione_modificata_dopo_creazione', 'piu_sezioni_verifica', 'verifica_vuota'))
);
--> statement-breakpoint
-- Stessa lettura di parseVerifica() in server/src/services/issue-verification.ts: prima sezione «## Verifica»
-- fuori dai blocchi di codice, fino al titolo #/## successivo; spazi finali tolti riga per riga, poi trim.
CREATE FUNCTION "verifica"."estrai_sezione"(descrizione text, OUT testo text, OUT sezioni integer)
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE
	righe text[] := string_to_array(replace(replace(coalesce(descrizione, ''), E'\r\n', E'\n'), E'\r', E'\n'), E'\n');
	n integer := coalesce(array_length(righe, 1), 0);
	riga text;
	marcatore text;
	recinto text := NULL;
	inizio integer := 0;
	fine integer := 0;
BEGIN
	sezioni := 0;
	FOR i IN 1..n LOOP
		riga := righe[i];
		marcatore := substring(riga FROM '^ {0,3}(`{3,}|~{3,})');
		IF marcatore IS NOT NULL THEN
			IF recinto IS NULL THEN recinto := left(marcatore, 1);
			ELSIF recinto = left(marcatore, 1) THEN recinto := NULL;
			END IF;
			CONTINUE;
		END IF;
		CONTINUE WHEN recinto IS NOT NULL;
		IF riga ~* '^ {0,3}##[ \t]+verifica[ \t]*#*[ \t]*$' THEN
			sezioni := sezioni + 1;
			IF inizio = 0 THEN inizio := i; ELSIF fine = 0 THEN fine := i; END IF;
			CONTINUE;
		END IF;
		IF inizio <> 0 AND fine = 0 AND riga ~ '^ {0,3}#{1,2}([ \t]|$)' THEN fine := i; END IF;
	END LOOP;
	IF inizio = 0 THEN
		testo := NULL;
		RETURN;
	END IF;
	IF fine = 0 THEN fine := n + 1; END IF;
	testo := array_to_string(righe[inizio + 1:fine - 1], E'\n');
	testo := regexp_replace(testo, '[ \t]+$', '', 'gn');
	testo := btrim(testo, E' \t\n\r\f\v ﻿');
END
$$;
--> statement-breakpoint
CREATE FUNCTION "verifica"."registra_revisione"(p_issue_id uuid, p_company_id uuid, p_campo text, p_operazione text, p_prima text, p_dopo text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
	INSERT INTO verifica.revisioni (issue_id, company_id, campo, operazione, prima, dopo, db_session_user, db_current_user,
		attore_dichiarato, application_name, client_addr)
	VALUES (p_issue_id, p_company_id, p_campo, p_operazione, p_prima, p_dopo, session_user, current_user,
		nullif(current_setting('paperclip.attore', true), ''), nullif(current_setting('application_name', true), ''),
		inet_client_addr());
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "verifica"."registra_revisione"(uuid, uuid, text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
-- Copia delle Verifiche dei task aperti: unico INSERT fatto fuori da crea-task, prima che esista il trigger.
INSERT INTO "verifica"."issue_verifiche" ("issue_id", "company_id", "testo", "origine", "scritta_per_agente_id",
	"scritta_per_utente_id", "scritta_il")
SELECT i."id", i."company_id", s.testo, 'migrazione-0335', i."created_by_agent_id", i."created_by_user_id", i."created_at"
FROM "issues" i
CROSS JOIN LATERAL "verifica"."estrai_sezione"(i."description") s
WHERE i."status" NOT IN ('done', 'cancelled') AND s.testo IS NOT NULL;
--> statement-breakpoint
-- Punto di partenza dello storico: testo intero di descrizione e Verifica al momento della migrazione.
INSERT INTO "verifica"."revisioni" ("issue_id", "company_id", "campo", "operazione", "prima", "dopo")
SELECT i."id", i."company_id", 'descrizione', 'MIGRAZIONE', NULL, i."description"
FROM "issues" i WHERE i."status" NOT IN ('done', 'cancelled');
--> statement-breakpoint
INSERT INTO "verifica"."revisioni" ("issue_id", "company_id", "campo", "operazione", "prima", "dopo")
SELECT v."issue_id", v."company_id", 'verifica', 'MIGRAZIONE', NULL, v."testo" FROM "verifica"."issue_verifiche" v;
--> statement-breakpoint
-- Da ricontrollare: descrizione cambiata dopo la creazione. Lo storico tiene 200 caratteri, quindi si elencano
-- solo chi e quando: chi ha toccato la Verifica non si deduce, il campo resta assente.
INSERT INTO "verifica"."da_ricontrollare" ("issue_id", "motivo", "dettagli")
SELECT v."issue_id", 'descrizione_modificata_dopo_creazione', jsonb_build_object(
	'modifiche', jsonb_agg(jsonb_build_object(
		'activity_id', a."id", 'il', a."created_at", 'actor_type', a."actor_type", 'actor_id', a."actor_id",
		'agent_id', a."agent_id", 'creatore', (a."agent_id" IS NOT DISTINCT FROM i."created_by_agent_id"
			AND (a."agent_id" IS NOT NULL OR a."actor_id" IS NOT DISTINCT FROM i."created_by_user_id")))
		ORDER BY a."created_at"),
	'modificata_da_altri', bool_or(NOT (a."agent_id" IS NOT DISTINCT FROM i."created_by_agent_id"
			AND (a."agent_id" IS NOT NULL OR a."actor_id" IS NOT DISTINCT FROM i."created_by_user_id"))),
	'contenuto_modifica', 'non ricostruibile: lo storico conserva solo i primi 200 caratteri')
FROM "verifica"."issue_verifiche" v
JOIN "issues" i ON i."id" = v."issue_id"
JOIN "activity_log" a ON a."entity_type" = 'issue' AND a."entity_id" = v."issue_id"::text
	AND a."action" = 'issue.updated' AND a."details" -> '_previous' ? 'description'
	AND a."created_at" > i."created_at"
GROUP BY v."issue_id";
--> statement-breakpoint
INSERT INTO "verifica"."da_ricontrollare" ("issue_id", "motivo", "dettagli")
SELECT i."id", 'piu_sezioni_verifica', jsonb_build_object('sezioni', s.sezioni)
FROM "issues" i CROSS JOIN LATERAL "verifica"."estrai_sezione"(i."description") s
WHERE i."status" NOT IN ('done', 'cancelled') AND s.sezioni > 1;
--> statement-breakpoint
INSERT INTO "verifica"."da_ricontrollare" ("issue_id", "motivo")
SELECT v."issue_id", 'verifica_vuota' FROM "verifica"."issue_verifiche" v WHERE v."testo" = '';
--> statement-breakpoint
CREATE FUNCTION "verifica"."proteggi_verifica"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
	IF TG_OP = 'DELETE' THEN
		RAISE EXCEPTION 'Verifica di % non cancellabile (AGE-5536)', OLD.issue_id USING ERRCODE = 'insufficient_privilege';
	END IF;
	IF session_user <> 'paperclip_crea_task' THEN
		RAISE EXCEPTION 'Verifica scrivibile solo da paperclip_crea_task, non da % (AGE-5536)', session_user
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
	NEW.aggiornata_da_db := session_user;
	NEW.aggiornata_il := now();
	RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE FUNCTION "verifica"."storico_verifica"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
	PERFORM verifica.registra_revisione(NEW.issue_id, NEW.company_id, 'verifica', TG_OP,
		CASE WHEN TG_OP = 'UPDATE' THEN OLD.testo END, NEW.testo);
	RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION "verifica"."storico_descrizione"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
	PERFORM verifica.registra_revisione(NEW.id, NEW.company_id, 'descrizione', TG_OP,
		CASE WHEN TG_OP = 'UPDATE' THEN OLD.description END, NEW.description);
	RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION "verifica"."storico_immutabile"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
	RAISE EXCEPTION '% su verifica.% non permesso: lo storico si scrive solo in aggiunta (AGE-5536)', TG_OP, TG_TABLE_NAME
		USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER "issue_verifiche_scrittura" BEFORE INSERT OR UPDATE OR DELETE ON "verifica"."issue_verifiche"
	FOR EACH ROW EXECUTE FUNCTION "verifica"."proteggi_verifica"();
--> statement-breakpoint
CREATE TRIGGER "issue_verifiche_storico" AFTER INSERT OR UPDATE ON "verifica"."issue_verifiche"
	FOR EACH ROW EXECUTE FUNCTION "verifica"."storico_verifica"();
--> statement-breakpoint
CREATE TRIGGER "revisioni_immutabili" BEFORE UPDATE OR DELETE ON "verifica"."revisioni"
	FOR EACH ROW EXECUTE FUNCTION "verifica"."storico_immutabile"();
--> statement-breakpoint
CREATE TRIGGER "revisioni_niente_truncate" BEFORE TRUNCATE ON "verifica"."revisioni"
	FOR EACH STATEMENT EXECUTE FUNCTION "verifica"."storico_immutabile"();
--> statement-breakpoint
CREATE TRIGGER "issue_verifiche_niente_truncate" BEFORE TRUNCATE ON "verifica"."issue_verifiche"
	FOR EACH STATEMENT EXECUTE FUNCTION "verifica"."storico_immutabile"();
--> statement-breakpoint
CREATE TRIGGER "issues_storico_descrizione_insert" AFTER INSERT ON "issues"
	FOR EACH ROW EXECUTE FUNCTION "verifica"."storico_descrizione"();
--> statement-breakpoint
CREATE TRIGGER "issues_storico_descrizione_update" AFTER UPDATE OF "description" ON "issues"
	FOR EACH ROW WHEN (OLD."description" IS DISTINCT FROM NEW."description")
	EXECUTE FUNCTION "verifica"."storico_descrizione"();
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA "verifica" FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL SEQUENCES IN SCHEMA "verifica" FROM PUBLIC;
--> statement-breakpoint
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_crea_task') THEN
		GRANT USAGE ON SCHEMA verifica TO paperclip_crea_task;
		GRANT SELECT, INSERT, UPDATE ON verifica.issue_verifiche TO paperclip_crea_task;
		GRANT SELECT ON verifica.revisioni, verifica.da_ricontrollare TO paperclip_crea_task;
	END IF;
END
$$;
