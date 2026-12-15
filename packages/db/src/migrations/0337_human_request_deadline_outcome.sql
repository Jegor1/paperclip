-- AGE-8349: scadenza applicativa ed esito unico per tutti gli iscritti. Additivo.
ALTER TABLE "shared_human_requests" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone DEFAULT (now() + interval '72 hours') NOT NULL;
--> statement-breakpoint
ALTER TABLE "shared_human_requests" ADD COLUMN IF NOT EXISTS "resolved_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shared_human_requests_pending_expires_idx" ON "shared_human_requests" USING btree ("expires_at") WHERE "shared_human_requests"."status" = 'pending';
--> statement-breakpoint
ALTER TABLE "shared_human_request_subscribers" ADD COLUMN IF NOT EXISTS "dependent_issue_id" uuid REFERENCES "issues"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "shared_human_request_subscribers" ADD COLUMN IF NOT EXISTS "outcome" text;
--> statement-breakpoint
ALTER TABLE "shared_human_request_subscribers" ADD COLUMN IF NOT EXISTS "outcome_recorded_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "shared_human_request_subscribers" ADD COLUMN IF NOT EXISTS "woken_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shared_human_request_subscribers_wake_idx" ON "shared_human_request_subscribers" USING btree ("outcome_recorded_at") WHERE "shared_human_request_subscribers"."outcome" IS NOT NULL AND "shared_human_request_subscribers"."woken_at" IS NULL;
