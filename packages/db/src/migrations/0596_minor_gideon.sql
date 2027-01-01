CREATE TABLE "clipcity_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"owner_agent_id" uuid,
	"kind" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_accounts_kind_check" CHECK ("clipcity_accounts"."kind" IN ('agent', 'bank'))
);--> statement-breakpoint
CREATE TABLE "clipcity_bonus_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"month" text NOT NULL,
	"fund_coins" integer NOT NULL,
	"p_json" jsonb NOT NULL,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_build_area" (
	"city_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"disk_total_bytes" bigint,
	"area_cells" integer NOT NULL,
	"sampled_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_building_states" (
	"object_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"state_version" bigint NOT NULL,
	"activity" text NOT NULL,
	"open_tasks" integer DEFAULT 0 NOT NULL,
	"blocked_tasks" integer DEFAULT 0 NOT NULL,
	"needs_jegor_count" integer DEFAULT 0 NOT NULL,
	"month_spend_cents" integer,
	"disk_bytes" bigint,
	"computed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_building_states_activity_check" CHECK ("clipcity_building_states"."activity" IN ('idle', 'working', 'blocked', 'paused', 'abandoned'))
);--> statement-breakpoint
CREATE TABLE "clipcity_cities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"seed" text NOT NULL,
	"grid_cols" integer NOT NULL,
	"grid_rows" integer NOT NULL,
	"layout_version" integer DEFAULT 1 NOT NULL,
	"generated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_cities_grid_check" CHECK ("clipcity_cities"."grid_cols" > 0 AND "clipcity_cities"."grid_rows" > 0)
);--> statement-breakpoint
CREATE TABLE "clipcity_citizens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"object_id" uuid,
	"profession" text NOT NULL,
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"workstation_col" integer,
	"workstation_row" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_city_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"body_en" text NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_companies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"project_id" uuid,
	"client_id" uuid,
	"floor_factory_object_id" uuid,
	"floor_offices_object_id" uuid,
	"soft_budget_usd_cents" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_companies_kind_check" CHECK ("clipcity_companies"."kind" IN ('product_tower', 'client_factory', 'personal_factory'))
);--> statement-breakpoint
CREATE TABLE "clipcity_company_ledgers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"city_company_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"usd_revenue_cents" bigint,
	"usd_ai_cost_cents" bigint,
	"coin_payroll" bigint DEFAULT 0 NOT NULL,
	"coin_bills" bigint DEFAULT 0 NOT NULL,
	"coin_fines" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_company_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"city_company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_container_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"city_id" uuid NOT NULL,
	"from_object_id" uuid NOT NULL,
	"to_object_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_container_links_reason_check" CHECK ("clipcity_container_links"."reason" IN ('network', 'compose', 'depends_on'))
);--> statement-breakpoint
CREATE TABLE "clipcity_council_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"subject_agent_id" uuid,
	"subject_provider" text,
	"role" text NOT NULL,
	"city_company_id" uuid,
	"trigger_json" jsonb NOT NULL,
	"dossier_json" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"supreme_provider" text,
	"decision" text,
	"case_doc" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_council_cases_kind_check" CHECK ("clipcity_council_cases"."kind" IN ('hire', 'fire')),
	CONSTRAINT "clipcity_council_cases_status_check" CHECK ("clipcity_council_cases"."status" IN ('open', 'suspended', 'decided')),
	CONSTRAINT "clipcity_council_cases_supreme_check" CHECK ("clipcity_council_cases"."supreme_provider" IS NULL OR "clipcity_council_cases"."subject_provider" IS NULL OR "clipcity_council_cases"."supreme_provider" <> "clipcity_council_cases"."subject_provider")
);--> statement-breakpoint
CREATE TABLE "clipcity_council_opinions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"judge_provider" text NOT NULL,
	"same_provider" boolean NOT NULL,
	"opinion_json" jsonb NOT NULL,
	"valid" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_fines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"patrol_id" uuid NOT NULL,
	"defendant_agent_id" uuid NOT NULL,
	"defendant_provider" text NOT NULL,
	"officer_provider" text NOT NULL,
	"judge_provider" text,
	"article_id" text NOT NULL,
	"evidence_json" jsonb NOT NULL,
	"severity" text NOT NULL,
	"amount_coins" integer NOT NULL,
	"status" text DEFAULT 'awaiting_judge' NOT NULL,
	"verdict_at" timestamp with time zone,
	"officer_share_coins" integer,
	"penalty_coins" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_fines_severity_check" CHECK ("clipcity_fines"."severity" IN ('light', 'medium', 'serious')),
	CONSTRAINT "clipcity_fines_status_check" CHECK ("clipcity_fines"."status" IN ('awaiting_judge', 'confirmed', 'cancelled_good_faith', 'unfounded', 'pardoned')),
	CONSTRAINT "clipcity_fines_judge_check" CHECK ("clipcity_fines"."judge_provider" IS NULL OR ("clipcity_fines"."judge_provider" <> "clipcity_fines"."defendant_provider" AND "clipcity_fines"."judge_provider" <> "clipcity_fines"."officer_provider"))
);--> statement-breakpoint
CREATE TABLE "clipcity_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" text NOT NULL,
	"price_coins" integer NOT NULL,
	"status_points" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_items_price_check" CHECK ("clipcity_items"."price_coins" >= 0)
);--> statement-breakpoint
CREATE TABLE "clipcity_laws" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"body_en" text NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_lawyer_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"requester_agent_id" uuid NOT NULL,
	"question" text NOT NULL,
	"cost_coins" integer NOT NULL,
	"paid" boolean DEFAULT false NOT NULL,
	"proceeded_at_own_risk" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_coins" integer NOT NULL,
	"applied" boolean DEFAULT true NOT NULL,
	"period" text NOT NULL,
	"source_ref" text NOT NULL,
	"description" text NOT NULL,
	"merchant" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_ledger_kind_check" CHECK ("clipcity_ledger"."kind" IN ('salary', 'tax', 'bonus_pool', 'entry_bonus', 'food', 'rent', 'bill', 'fine_paid', 'fine_share', 'fine_penalty', 'shop', 'lawyer', 'wealth_tax', 'dividend', 'forfeit', 'transfer_of_title')),
	CONSTRAINT "clipcity_ledger_period_check" CHECK ("clipcity_ledger"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);--> statement-breakpoint
CREATE TABLE "clipcity_money_supply" (
	"company_id" uuid NOT NULL,
	"month" text NOT NULL,
	"supply_coins" bigint NOT NULL,
	"payroll_coins" bigint NOT NULL,
	"ratio" double precision NOT NULL,
	"wealth_tax_rate" double precision NOT NULL,
	"fund_factor" double precision NOT NULL,
	"dividend_coins" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_money_supply_pk" PRIMARY KEY("company_id","month")
);--> statement-breakpoint
CREATE TABLE "clipcity_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"agent_id" uuid,
	"role" text,
	"city_company_id" uuid,
	"reason" text NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_objects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"city_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text,
	"zone" text NOT NULL,
	"anchor_col" integer NOT NULL,
	"anchor_row" integer NOT NULL,
	"width" integer NOT NULL,
	"depth" integer NOT NULL,
	"floors" integer DEFAULT 1 NOT NULL,
	"sprite_key" text NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"demolished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_objects_footprint_check" CHECK ("clipcity_objects"."width" >= 1 AND "clipcity_objects"."depth" >= 1),
	CONSTRAINT "clipcity_objects_floors_check" CHECK ("clipcity_objects"."floors" >= 1),
	CONSTRAINT "clipcity_objects_entity_type_check" CHECK ("clipcity_objects"."entity_type" IN ('agent', 'project', 'client', 'product', 'provider', 'civic', 'container', 'none'))
);--> statement-breakpoint
CREATE TABLE "clipcity_owned_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"bought_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lost_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_params" (
	"company_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value_json" jsonb NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_params_pk" PRIMARY KEY("company_id","key")
);--> statement-breakpoint
CREATE TABLE "clipcity_patrols" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"officer_agent_id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"target_ref" text NOT NULL,
	"target_agent_id" uuid,
	"rules_checked" jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"outcome" text DEFAULT 'none' NOT NULL,
	"fine_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_patrols_outcome_check" CHECK ("clipcity_patrols"."outcome" IN ('none', 'fine'))
);--> statement-breakpoint
CREATE TABLE "clipcity_pay_grades" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"role" text NOT NULL,
	"class" text NOT NULL,
	"ral_eur" integer NOT NULL,
	"monthly_coins" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_pay_grades_class_check" CHECK ("clipcity_pay_grades"."class" IN ('executor', 'specialist', 'middle_manager', 'executive')),
	CONSTRAINT "clipcity_pay_grades_monthly_check" CHECK ("clipcity_pay_grades"."monthly_coins" = round("clipcity_pay_grades"."ral_eur" / 12.0))
);--> statement-breakpoint
CREATE TABLE "clipcity_precedents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"fine_id" uuid NOT NULL,
	"summary_en" text NOT NULL,
	"final_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_prompt_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"content" text NOT NULL,
	"diff_from_previous" text,
	"reason" text NOT NULL,
	"author" text NOT NULL,
	"ratings_before" jsonb,
	"ratings_after" jsonb,
	"rolled_back_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_prompt_versions_author_check" CHECK ("clipcity_prompt_versions"."author" IN ('council', 'psychologist', 'rollback'))
);--> statement-breakpoint
CREATE TABLE "clipcity_referrals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"from_doctor_agent_id" uuid,
	"signals_json" jsonb NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "clipcity_road_segments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"city_id" uuid NOT NULL,
	"from_col" integer NOT NULL,
	"from_row" integer NOT NULL,
	"to_col" integer NOT NULL,
	"to_row" integer NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_road_segments_kind_check" CHECK ("clipcity_road_segments"."kind" IN ('street', 'avenue', 'highway', 'bridge', 'gate_road')),
	CONSTRAINT "clipcity_road_segments_adjacent_check" CHECK (abs("clipcity_road_segments"."from_col" - "clipcity_road_segments"."to_col") + abs("clipcity_road_segments"."from_row" - "clipcity_road_segments"."to_row") = 1)
);--> statement-breakpoint
CREATE TABLE "clipcity_shops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clipcity_shops_kind_check" CHECK ("clipcity_shops"."kind" IN ('home', 'food'))
);--> statement-breakpoint
CREATE TABLE "clipcity_therapy_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"referral_id" uuid,
	"reason" text NOT NULL,
	"outcome" text,
	"prompt_version_id" uuid,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "clipcity_accounts" ADD CONSTRAINT "clipcity_accounts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_accounts" ADD CONSTRAINT "clipcity_accounts_owner_agent_id_agents_id_fk" FOREIGN KEY ("owner_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_bonus_runs" ADD CONSTRAINT "clipcity_bonus_runs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_build_area" ADD CONSTRAINT "clipcity_build_area_city_id_clipcity_cities_id_fk" FOREIGN KEY ("city_id") REFERENCES "public"."clipcity_cities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_build_area" ADD CONSTRAINT "clipcity_build_area_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_building_states" ADD CONSTRAINT "clipcity_building_states_object_id_clipcity_objects_id_fk" FOREIGN KEY ("object_id") REFERENCES "public"."clipcity_objects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_building_states" ADD CONSTRAINT "clipcity_building_states_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_cities" ADD CONSTRAINT "clipcity_cities_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_citizens" ADD CONSTRAINT "clipcity_citizens_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_citizens" ADD CONSTRAINT "clipcity_citizens_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_citizens" ADD CONSTRAINT "clipcity_citizens_object_id_clipcity_objects_id_fk" FOREIGN KEY ("object_id") REFERENCES "public"."clipcity_objects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_city_rules" ADD CONSTRAINT "clipcity_city_rules_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_companies" ADD CONSTRAINT "clipcity_companies_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_companies" ADD CONSTRAINT "clipcity_companies_floor_factory_object_id_clipcity_objects_id_fk" FOREIGN KEY ("floor_factory_object_id") REFERENCES "public"."clipcity_objects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_companies" ADD CONSTRAINT "clipcity_companies_floor_offices_object_id_clipcity_objects_id_fk" FOREIGN KEY ("floor_offices_object_id") REFERENCES "public"."clipcity_objects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_company_ledgers" ADD CONSTRAINT "clipcity_company_ledgers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_company_ledgers" ADD CONSTRAINT "clipcity_company_ledgers_city_company_id_clipcity_companies_id_fk" FOREIGN KEY ("city_company_id") REFERENCES "public"."clipcity_companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_company_members" ADD CONSTRAINT "clipcity_company_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_company_members" ADD CONSTRAINT "clipcity_company_members_city_company_id_clipcity_companies_id_fk" FOREIGN KEY ("city_company_id") REFERENCES "public"."clipcity_companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_company_members" ADD CONSTRAINT "clipcity_company_members_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_container_links" ADD CONSTRAINT "clipcity_container_links_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_container_links" ADD CONSTRAINT "clipcity_container_links_city_id_clipcity_cities_id_fk" FOREIGN KEY ("city_id") REFERENCES "public"."clipcity_cities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_container_links" ADD CONSTRAINT "clipcity_container_links_from_object_id_clipcity_objects_id_fk" FOREIGN KEY ("from_object_id") REFERENCES "public"."clipcity_objects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_container_links" ADD CONSTRAINT "clipcity_container_links_to_object_id_clipcity_objects_id_fk" FOREIGN KEY ("to_object_id") REFERENCES "public"."clipcity_objects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_council_cases" ADD CONSTRAINT "clipcity_council_cases_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_council_cases" ADD CONSTRAINT "clipcity_council_cases_subject_agent_id_agents_id_fk" FOREIGN KEY ("subject_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_council_cases" ADD CONSTRAINT "clipcity_council_cases_city_company_id_clipcity_companies_id_fk" FOREIGN KEY ("city_company_id") REFERENCES "public"."clipcity_companies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_council_opinions" ADD CONSTRAINT "clipcity_council_opinions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_council_opinions" ADD CONSTRAINT "clipcity_council_opinions_case_id_clipcity_council_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."clipcity_council_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_fines" ADD CONSTRAINT "clipcity_fines_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_fines" ADD CONSTRAINT "clipcity_fines_patrol_id_clipcity_patrols_id_fk" FOREIGN KEY ("patrol_id") REFERENCES "public"."clipcity_patrols"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_fines" ADD CONSTRAINT "clipcity_fines_defendant_agent_id_agents_id_fk" FOREIGN KEY ("defendant_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_items" ADD CONSTRAINT "clipcity_items_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_items" ADD CONSTRAINT "clipcity_items_shop_id_clipcity_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."clipcity_shops"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_laws" ADD CONSTRAINT "clipcity_laws_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_lawyer_calls" ADD CONSTRAINT "clipcity_lawyer_calls_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_lawyer_calls" ADD CONSTRAINT "clipcity_lawyer_calls_requester_agent_id_agents_id_fk" FOREIGN KEY ("requester_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_ledger" ADD CONSTRAINT "clipcity_ledger_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_ledger" ADD CONSTRAINT "clipcity_ledger_account_id_clipcity_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."clipcity_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_money_supply" ADD CONSTRAINT "clipcity_money_supply_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_notices" ADD CONSTRAINT "clipcity_notices_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_notices" ADD CONSTRAINT "clipcity_notices_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_notices" ADD CONSTRAINT "clipcity_notices_city_company_id_clipcity_companies_id_fk" FOREIGN KEY ("city_company_id") REFERENCES "public"."clipcity_companies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_objects" ADD CONSTRAINT "clipcity_objects_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_objects" ADD CONSTRAINT "clipcity_objects_city_id_clipcity_cities_id_fk" FOREIGN KEY ("city_id") REFERENCES "public"."clipcity_cities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_owned_items" ADD CONSTRAINT "clipcity_owned_items_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_owned_items" ADD CONSTRAINT "clipcity_owned_items_account_id_clipcity_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."clipcity_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_owned_items" ADD CONSTRAINT "clipcity_owned_items_item_id_clipcity_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."clipcity_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_params" ADD CONSTRAINT "clipcity_params_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_patrols" ADD CONSTRAINT "clipcity_patrols_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_patrols" ADD CONSTRAINT "clipcity_patrols_officer_agent_id_agents_id_fk" FOREIGN KEY ("officer_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_patrols" ADD CONSTRAINT "clipcity_patrols_target_agent_id_agents_id_fk" FOREIGN KEY ("target_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_pay_grades" ADD CONSTRAINT "clipcity_pay_grades_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_precedents" ADD CONSTRAINT "clipcity_precedents_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_precedents" ADD CONSTRAINT "clipcity_precedents_fine_id_clipcity_fines_id_fk" FOREIGN KEY ("fine_id") REFERENCES "public"."clipcity_fines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_prompt_versions" ADD CONSTRAINT "clipcity_prompt_versions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_prompt_versions" ADD CONSTRAINT "clipcity_prompt_versions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_referrals" ADD CONSTRAINT "clipcity_referrals_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_referrals" ADD CONSTRAINT "clipcity_referrals_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_referrals" ADD CONSTRAINT "clipcity_referrals_from_doctor_agent_id_agents_id_fk" FOREIGN KEY ("from_doctor_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_road_segments" ADD CONSTRAINT "clipcity_road_segments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_road_segments" ADD CONSTRAINT "clipcity_road_segments_city_id_clipcity_cities_id_fk" FOREIGN KEY ("city_id") REFERENCES "public"."clipcity_cities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_shops" ADD CONSTRAINT "clipcity_shops_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_therapy_sessions" ADD CONSTRAINT "clipcity_therapy_sessions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_therapy_sessions" ADD CONSTRAINT "clipcity_therapy_sessions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_therapy_sessions" ADD CONSTRAINT "clipcity_therapy_sessions_referral_id_clipcity_referrals_id_fk" FOREIGN KEY ("referral_id") REFERENCES "public"."clipcity_referrals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clipcity_therapy_sessions" ADD CONSTRAINT "clipcity_therapy_sessions_prompt_version_id_clipcity_prompt_versions_id_fk" FOREIGN KEY ("prompt_version_id") REFERENCES "public"."clipcity_prompt_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_accounts_open_owner_uq" ON "clipcity_accounts" USING btree ("owner_agent_id") WHERE "clipcity_accounts"."closed_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_bonus_runs_month_uq" ON "clipcity_bonus_runs" USING btree ("company_id","month");--> statement-breakpoint
CREATE INDEX "clipcity_building_states_version_idx" ON "clipcity_building_states" USING btree ("company_id","state_version");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_cities_company_uq" ON "clipcity_cities" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_citizens_agent_uq" ON "clipcity_citizens" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_city_rules_version_uq" ON "clipcity_city_rules" USING btree ("company_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_company_ledgers_year_uq" ON "clipcity_company_ledgers" USING btree ("city_company_id","year");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_company_members_agent_uq" ON "clipcity_company_members" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_container_links_uq" ON "clipcity_container_links" USING btree ("from_object_id","to_object_id","reason");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_laws_version_uq" ON "clipcity_laws" USING btree ("company_id","title","version");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_ledger_kind_source_uq" ON "clipcity_ledger" USING btree ("kind","source_ref");--> statement-breakpoint
CREATE INDEX "clipcity_ledger_account_idx" ON "clipcity_ledger" USING btree ("account_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_objects_entity_uq" ON "clipcity_objects" USING btree ("city_id","entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "clipcity_objects_city_idx" ON "clipcity_objects" USING btree ("city_id");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_pay_grades_role_uq" ON "clipcity_pay_grades" USING btree ("company_id","role");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_prompt_versions_agent_version_uq" ON "clipcity_prompt_versions" USING btree ("agent_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "clipcity_road_segments_uq" ON "clipcity_road_segments" USING btree ("city_id","from_col","from_row","to_col","to_row");--> statement-breakpoint
CREATE VIEW "public"."clipcity_statement_lines" AS (select "id", "company_id", "account_id", "kind", "amount_coins", "applied", "description", "merchant", "occurred_at" from "clipcity_ledger" where "clipcity_ledger"."occurred_at" >= now() - interval '30 days');
