-- AGE-7105 (AGE-7079, correzione 2): quando un task è entrato in backlog. Serve all'allarme periodico
-- sui blocker fermi in backlog da oltre 3 ore; ogni ingresso in backlog è un episodio nuovo.
-- La mantiene il database, così vale per ogni percorso di scrittura (API, servizi, import).
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "backlog_entered_at" timestamp with time zone;
--> statement-breakpoint
-- Task già in backlog: updated_at non è mai più vecchio dell'ingresso reale, al massimo ritarda l'allarme.
UPDATE "issues" SET "backlog_entered_at" = date_trunc('milliseconds', "updated_at") WHERE "status" = 'backlog' AND "backlog_entered_at" IS NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION track_issue_backlog_entered_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'backlog' THEN
    NEW.backlog_entered_at := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    NEW.backlog_entered_at := coalesce(NEW.backlog_entered_at, date_trunc('milliseconds', now()));
  ELSIF OLD.status IS DISTINCT FROM 'backlog'
    AND NEW.backlog_entered_at IS NOT DISTINCT FROM OLD.backlog_entered_at THEN
    NEW.backlog_entered_at := date_trunc('milliseconds', now());
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS issues_track_backlog_entered_at ON "issues";
--> statement-breakpoint
CREATE TRIGGER issues_track_backlog_entered_at BEFORE INSERT OR UPDATE ON "issues"
  FOR EACH ROW EXECUTE FUNCTION track_issue_backlog_entered_at();
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issues_backlog_entered_at_idx" ON "issues" ("backlog_entered_at")
  WHERE "status" = 'backlog';
