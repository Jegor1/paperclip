-- paperclip:migration-compat online_compatible: adds an independent ledger for one-time approval consumption.
-- Protected installations apply the same idempotent DDL through irrigidisci.sql as superuser.
DO $$
BEGIN
  IF to_regnamespace('verifica') IS NULL OR NOT has_schema_privilege(current_user, 'verifica', 'CREATE') THEN
    RAISE NOTICE 'verifica is protected: apply the approval ledger with irrigidisci.sql';
    RETURN;
  END IF;
  ALTER TABLE verifica.issue_verifiche ADD COLUMN IF NOT EXISTS scritta_utente_id text;
  CREATE INDEX IF NOT EXISTS issue_verifiche_utente_idx ON verifica.issue_verifiche (scritta_utente_id, scritta_il);
  CREATE TABLE IF NOT EXISTS verifica.approvazioni_consumate (
    approvazione_id uuid PRIMARY KEY,
    issue_id uuid NOT NULL,
    company_id uuid NOT NULL,
    consumata_il timestamptz NOT NULL DEFAULT now()
  );
  INSERT INTO verifica.approvazioni_consumate (approvazione_id, issue_id, company_id)
    SELECT approvazione_id, issue_id, company_id FROM verifica.issue_verifiche
    WHERE approvazione_id IS NOT NULL
    ON CONFLICT (approvazione_id) DO NOTHING;
END
$$;
