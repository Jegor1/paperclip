-- AGE-5947: ritiro della migrazione 0335 senza perdere dati. Da superuser:
--   psql -v ON_ERROR_STOP=1 -f ritira.sql
-- Toglie la guardia e i trigger su issues, così Paperclip torna a lavorare come prima della 0335.
-- Lo schema verifica (Verifiche copiate, storico, elenco da ricontrollare) resta com'è: cancellarlo è una
-- cancellazione di dati e va chiesta a Jegor. La riga della 0335 in drizzle.__drizzle_migrations resta:
-- il codice senza la 0335 la ignora, quello con la 0335 non la rilancia.
-- Per riattivare: rilanciare le due CREATE TRIGGER su issues della 0335, quella della 0336 e poi irrigidisci.sql.
\set ON_ERROR_STOP 1
BEGIN;
DROP EVENT TRIGGER IF EXISTS verifica_guardia_trigger;
DROP TRIGGER IF EXISTS issues_storico_descrizione_insert ON public.issues;
DROP TRIGGER IF EXISTS issues_storico_descrizione_update ON public.issues;
DROP TRIGGER IF EXISTS issues_verifica_alla_nascita ON public.issues;
COMMIT;
SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.issues'::regclass AND (tgname LIKE 'issues_storico_%' OR tgname = 'issues_verifica_alla_nascita');
