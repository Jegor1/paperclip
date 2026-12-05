-- AGE-7565: storico additivo delle percentuali quota Claude/Codex lette dalle connessioni AI gestite.
-- Solo identificativi e percentuali, nessuna credenziale. Nessuna cancellazione automatica.
CREATE TABLE "quota_window_observations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"account_key" text NOT NULL,
	"account_label" text,
	"window_label" text NOT NULL,
	"used_percent" real NOT NULL,
	"resets_at" timestamp with time zone,
	"source" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "quota_window_observations" ADD CONSTRAINT "quota_window_observations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "quota_window_observations_company_account_observed_idx" ON "quota_window_observations" USING btree ("company_id","account_key","observed_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "quota_window_observations_reading_uq" ON "quota_window_observations" USING btree ("company_id","account_key","window_label","observed_at");
