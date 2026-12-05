-- AGE-5947: ritiro della migrazione 0418 (già 0335 su develop) senza perdere dati. Da superuser:
--   psql -v ON_ERROR_STOP=1 -f ritira.sql
-- Toglie la guardia e i trigger su issues, così Paperclip torna a lavorare come prima della migrazione.
-- Lo schema verifica (Verifiche copiate, storico, elenco da ricontrollare) resta com'è: cancellarlo è una
-- cancellazione di dati e va chiesta a Jegor. La riga della 0418 in drizzle.__drizzle_migrations resta:
-- il codice senza la 0418 la ignora, quello con la 0418 non la rilancia.
-- Per riattivare: rilanciare le due CREATE TRIGGER su issues della 0418 e poi irrigidisci.sql.
\set ON_ERROR_STOP 1
BEGIN;
DROP EVENT TRIGGER IF EXISTS verifica_guardia_trigger;
DROP TRIGGER IF EXISTS issues_storico_descrizione_insert ON public.issues;
DROP TRIGGER IF EXISTS issues_storico_descrizione_update ON public.issues;
COMMIT;
SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.issues'::regclass AND tgname LIKE 'issues_storico_%';
