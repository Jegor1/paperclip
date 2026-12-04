ALTER TABLE "heartbeat_runs" ADD COLUMN "adapter_type_snapshot" text;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN "provider_snapshot" text;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN "model_snapshot" text;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN "task_phase_snapshot" text;
