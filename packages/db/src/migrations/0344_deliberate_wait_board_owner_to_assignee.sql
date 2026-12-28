-- AGE-10652: board-parked deliberate_wait_without_target recoveries froze their source tasks.
-- Give them back to the assignee recorded as return owner (idempotent; does not touch the issues).
UPDATE "issue_recovery_actions"
SET "owner_type" = 'agent',
    "owner_agent_id" = "return_owner_agent_id",
    "updated_at" = now()
WHERE "cause" = 'deliberate_wait_without_target'
  AND "owner_type" = 'board'
  AND "status" IN ('active', 'escalated')
  AND "return_owner_agent_id" IS NOT NULL;
