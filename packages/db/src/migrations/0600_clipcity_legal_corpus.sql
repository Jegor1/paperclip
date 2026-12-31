-- paperclip:migration-compat online_compatible: clipcity_city_rules, clipcity_laws and clipcity_precedents were created by 0596 and no previous release reads or writes them; the added columns have a default or accept NULL.
DROP INDEX "clipcity_city_rules_version_uq";--> statement-breakpoint
ALTER TABLE "clipcity_city_rules" ADD COLUMN "code" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_city_rules_code_version_uq" ON "clipcity_city_rules" USING btree ("company_id","code","version");--> statement-breakpoint
-- pgvector non c'e' nel Postgres incorporato e creare l'estensione richiede un superutente:
-- senza, l'avvio non deve fallire. Resta spenta solo la ricerca legale (law_search).
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS vector;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pgvector non disponibile (%): colonne di ricerca legale non create', SQLERRM;
  END;
  IF to_regtype('vector') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE "clipcity_laws" ADD COLUMN IF NOT EXISTS "embedding" vector(1536)';
    EXECUTE 'ALTER TABLE "clipcity_precedents" ADD COLUMN IF NOT EXISTS "embedding" vector(1536)';
  END IF;
END $$;
