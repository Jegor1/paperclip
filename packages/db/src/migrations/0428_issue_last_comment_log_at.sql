ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "last_comment_log_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "issues" i SET "last_comment_log_at" = s.ts
FROM (
  SELECT issue_id AS id, MAX(created_at) AS ts FROM "issue_comments" GROUP BY issue_id
) s WHERE s.id = i.id;
--> statement-breakpoint
UPDATE "issues" i SET "last_comment_log_at" = GREATEST(COALESCE(i."last_comment_log_at", to_timestamp(0)), s.ts)
FROM (
  SELECT entity_id::uuid AS id, MAX(created_at) AS ts
  FROM "activity_log"
  WHERE entity_type = 'issue'
    AND entity_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND NOT (action = 'issue.recovery_action_resolved'
      AND COALESCE(details->>'source', '') = 'source_revalidation'
      AND COALESCE(details->>'trigger', '') = 'read_projection')
    AND action NOT IN ('issue.read_marked','issue.read_unmarked','issue.inbox_archived','issue.inbox_unarchived')
  GROUP BY entity_id
) s WHERE s.id = i.id;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION issues_touch_last_comment_log_from_comment() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE issues SET last_comment_log_at = NEW.created_at
  WHERE id = NEW.issue_id
    AND (last_comment_log_at IS NULL OR last_comment_log_at < NEW.created_at);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS issue_comments_touch_last_activity ON issue_comments;
--> statement-breakpoint
CREATE TRIGGER issue_comments_touch_last_activity
  AFTER INSERT ON issue_comments
  FOR EACH ROW EXECUTE FUNCTION issues_touch_last_comment_log_from_comment();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION issues_touch_last_comment_log_from_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.entity_type = 'issue'
    AND NEW.entity_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND NEW.action NOT IN ('issue.read_marked','issue.read_unmarked','issue.inbox_archived','issue.inbox_unarchived')
    AND NOT (NEW.action = 'issue.recovery_action_resolved'
      AND COALESCE(NEW.details->>'source', '') = 'source_revalidation'
      AND COALESCE(NEW.details->>'trigger', '') = 'read_projection')
  THEN
    UPDATE issues SET last_comment_log_at = NEW.created_at
    WHERE id = NEW.entity_id::uuid
      AND (last_comment_log_at IS NULL OR last_comment_log_at < NEW.created_at);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS activity_log_touch_issue_last_activity ON activity_log;
--> statement-breakpoint
CREATE TRIGGER activity_log_touch_issue_last_activity
  AFTER INSERT ON activity_log
  FOR EACH ROW EXECUTE FUNCTION issues_touch_last_comment_log_from_activity();
