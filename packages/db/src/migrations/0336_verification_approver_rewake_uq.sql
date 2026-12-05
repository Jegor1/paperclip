-- AGE-7228: la ripresa dell'approvatore della Verifica prenota ogni tentativo con la sua chiave;
-- due passaggi concorrenti della recovery non possono accodare lo stesso tentativo.
CREATE UNIQUE INDEX IF NOT EXISTS "agent_wakeup_requests_verification_approver_rewake_uq" ON "agent_wakeup_requests" USING btree ("company_id","idempotency_key") WHERE "agent_wakeup_requests"."idempotency_key" LIKE 'verification_change_approver:%' AND "agent_wakeup_requests"."status" <> 'skipped';
