-- AGE-8348: richiesta umana formale condivisa per perimetro esatto. Additivo.
CREATE TABLE IF NOT EXISTS "shared_human_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE cascade,
	"addressee_user_id" text NOT NULL,
	"decision_kind" text NOT NULL,
	"action" text NOT NULL,
	"scope_digest" text NOT NULL,
	"resources" jsonb NOT NULL,
	"scope" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"origin_issue_id" uuid NOT NULL REFERENCES "issues"("id") ON DELETE cascade,
	"interaction_id" uuid NOT NULL REFERENCES "issue_thread_interactions"("id") ON DELETE cascade,
	"created_by_agent_id" uuid REFERENCES "agents"("id") ON DELETE set null,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "shared_human_requests_pending_key_uq" ON "shared_human_requests" USING btree ("company_id","addressee_user_id","decision_kind","action","scope_digest") WHERE "shared_human_requests"."status" = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shared_human_requests_interaction_idx" ON "shared_human_requests" USING btree ("interaction_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "shared_human_request_subscribers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE cascade,
	"request_id" uuid NOT NULL REFERENCES "shared_human_requests"("id") ON DELETE cascade,
	"issue_id" uuid NOT NULL REFERENCES "issues"("id") ON DELETE cascade,
	"subscribed_by_agent_id" uuid REFERENCES "agents"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "shared_human_request_subscribers_request_issue_uq" ON "shared_human_request_subscribers" USING btree ("request_id","issue_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shared_human_request_subscribers_issue_idx" ON "shared_human_request_subscribers" USING btree ("issue_id");
