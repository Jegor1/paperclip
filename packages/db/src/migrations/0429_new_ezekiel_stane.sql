ALTER TABLE "clipcity_laws" ADD COLUMN "embedding" vector(1536);--> statement-breakpoint
ALTER TABLE "clipcity_precedents" ADD COLUMN "embedding" vector(1536);