-- A precedent is a historical final decision. Corrections require a new row.
CREATE OR REPLACE FUNCTION clipcity_precedents_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  fine_company_id uuid;
  fine_status text;
  fine_verdict_at timestamptz;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'clipcity_precedents is immutable: % is not allowed', TG_OP
      USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT company_id, status, verdict_at INTO fine_company_id, fine_status, fine_verdict_at
    FROM clipcity_fines WHERE id = NEW.fine_id FOR SHARE;
  IF fine_company_id IS DISTINCT FROM NEW.company_id
     OR fine_status IS NULL
     OR fine_status NOT IN ('confirmed', 'cancelled_good_faith', 'unfounded', 'pardoned')
     OR fine_verdict_at IS NULL THEN
    RAISE EXCEPTION 'clipcity_precedents requires a final fine decision in the same company'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER clipcity_precedents_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON clipcity_precedents
  FOR EACH ROW EXECUTE FUNCTION clipcity_precedents_guard();
--> statement-breakpoint
CREATE TRIGGER clipcity_precedents_no_truncate
  BEFORE TRUNCATE ON clipcity_precedents
  FOR EACH STATEMENT EXECUTE FUNCTION clipcity_precedents_guard();
