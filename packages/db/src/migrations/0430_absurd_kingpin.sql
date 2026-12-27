DROP INDEX "clipcity_city_rules_version_uq";--> statement-breakpoint
ALTER TABLE "clipcity_city_rules" ADD COLUMN "code" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_city_rules_code_version_uq" ON "clipcity_city_rules" USING btree ("company_id","code","version");