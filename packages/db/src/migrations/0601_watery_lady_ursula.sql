CREATE TABLE "agent_proxy_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"agent_name" text NOT NULL,
	"adapter_type" text NOT NULL,
	"action_version" integer NOT NULL,
	"expected_configuration_revision" text NOT NULL,
	"approver_user_id" text NOT NULL,
	"created_by_agent_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_user_id" text
);
--> statement-breakpoint
ALTER TABLE "agent_proxy_approvals" ADD CONSTRAINT "agent_proxy_approvals_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proxy_approvals" ADD CONSTRAINT "agent_proxy_approvals_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proxy_approvals" ADD CONSTRAINT "agent_proxy_approvals_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proxy_approvals" ADD CONSTRAINT "agent_proxy_approvals_approver_user_id_user_id_fk" FOREIGN KEY ("approver_user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proxy_approvals" ADD CONSTRAINT "agent_proxy_approvals_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proxy_approvals" ADD CONSTRAINT "agent_proxy_approvals_resolved_by_user_id_user_id_fk" FOREIGN KEY ("resolved_by_user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_proxy_approvals_company_issue_idx" ON "agent_proxy_approvals" USING btree ("company_id","issue_id");--> statement-breakpoint
CREATE INDEX "agent_proxy_approvals_company_agent_idx" ON "agent_proxy_approvals" USING btree ("company_id","agent_id");