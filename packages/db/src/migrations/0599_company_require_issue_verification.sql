-- paperclip:migration-compat online_compatible: adds a boolean column with a constant default that the previous release never reads, and the UPDATE touches at most one companies row (by primary key), so no lock is held long and the previous release keeps working.
ALTER TABLE "companies" ADD COLUMN "require_issue_verification" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- AGE-5163/AGE-5951: la regola «ogni task nasce con la sua ## Verifica» è un'impostazione della company,
-- spenta per default (comportamento della versione ufficiale). La company dell'agenzia la tiene accesa.
UPDATE "companies" SET "require_issue_verification" = true WHERE "id" = 'c924008f-c695-4f65-bd1a-9b77069cac37';
