-- Custom SQL migration file, put your code below! --
-- City ledger is append-only: corrections are new movements, never edits.
CREATE OR REPLACE FUNCTION clipcity_ledger_reject_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'clipcity_ledger is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS clipcity_ledger_no_update_delete ON clipcity_ledger;
--> statement-breakpoint
CREATE TRIGGER clipcity_ledger_no_update_delete
  BEFORE UPDATE OR DELETE ON clipcity_ledger
  FOR EACH ROW EXECUTE FUNCTION clipcity_ledger_reject_change();
--> statement-breakpoint
DROP TRIGGER IF EXISTS clipcity_ledger_no_truncate ON clipcity_ledger;
--> statement-breakpoint
CREATE TRIGGER clipcity_ledger_no_truncate
  BEFORE TRUNCATE ON clipcity_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION clipcity_ledger_reject_change();
