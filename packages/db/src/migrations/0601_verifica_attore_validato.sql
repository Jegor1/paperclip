-- paperclip:migration-compat online_compatible: adds a nullable column and two indexes on a small table (one row per task Verifica) that the previous release never reads or writes.
-- AGE-13208 (requisiti AGE-13203): la riga della Verifica registra l'attore validato dal demone crea-task e
-- ogni approvazione può cambiare una sola riga. Dopo irrigidisci.sql la tabella è del proprietario dedicato e il
-- ruolo dell'app non può modificarla: in quel caso la migrazione non fa nulla e lo stesso DDL (idempotente) è in
-- packages/db/verifica/irrigidisci.sql; il demone, all'avvio, non parte se la colonna manca.
DO $$
BEGIN
	IF to_regclass('verifica.issue_verifiche') IS NULL THEN RETURN; END IF;
	IF NOT (pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = 'verifica.issue_verifiche'::regclass), 'USAGE')) THEN
		RAISE NOTICE 'verifica.issue_verifiche non è modificabile da %: si applica con irrigidisci.sql (AGE-13208)', current_user;
		RETURN;
	END IF;
	ALTER TABLE verifica.issue_verifiche ADD COLUMN IF NOT EXISTS scritta_attore_id uuid;
	CREATE UNIQUE INDEX IF NOT EXISTS issue_verifiche_approvazione_uidx ON verifica.issue_verifiche (approvazione_id) WHERE approvazione_id IS NOT NULL;
	CREATE INDEX IF NOT EXISTS issue_verifiche_attore_idx ON verifica.issue_verifiche (scritta_attore_id, scritta_il);
END
$$;
