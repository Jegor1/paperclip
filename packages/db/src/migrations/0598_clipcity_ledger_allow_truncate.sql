-- paperclip:migration-compat online_compatible: only drops the statement-level TRUNCATE trigger on clipcity_ledger added by 0597; the row-level UPDATE/DELETE trigger stays, and no release of the application ever issues TRUNCATE on this table, so the previous release behaves the same.
-- City ledger stays append-only row by row: UPDATE and DELETE remain rejected by
-- clipcity_ledger_no_update_delete (0597). TRUNCATE is an administrative/test operation the
-- application never runs; blocking it also blocked `TRUNCATE companies ... CASCADE`.
DROP TRIGGER IF EXISTS clipcity_ledger_no_truncate ON clipcity_ledger;
