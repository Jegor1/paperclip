import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { backlogBlockerMigrationService } from "../server/src/services/backlog-blocker-migration.js";

/**
 * Converts existing blocker relations that point at backlog tasks (AGE-8331).
 *   pnpm blockers:migrate-backlog                 preview only (default)
 *   pnpm blockers:migrate-backlog --apply         write changes
 *   pnpm blockers:migrate-backlog --company <id>  limit to one company
 *   pnpm blockers:migrate-backlog --json          machine-readable report
 * Safe to run more than once: a second run finds nothing to convert.
 */

function parseFlag(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : null;
}

async function main() {
  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;
  const db = createDb(dbUrl);
  const apply = process.argv.includes("--apply");
  const companyId = parseFlag("--company");
  const migration = backlogBlockerMigrationService(db);
  const report = apply
    ? await migration.apply({ companyId })
    : await migration.preview({ companyId });

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${apply ? "APPLIED" : "PREVIEW (no changes; add --apply)"}: ${report.entries.length} relations toward backlog`);
    console.log(`- converted tasks: ${report.plan.length}`);
    for (const item of report.plan) {
      console.log(
        `  ${item.blockedIdentifier ?? item.blockedIssueId}: remove ${item.removedBlockerIdentifiers.join(", ")}; ` +
        `${item.fromStatus}→${item.toStatus}; monitor ${item.monitorNextCheckAt ?? "none"} — ${item.reason}`,
      );
    }
    console.log(`- skipped, no wake path after removal (assign an agent first): ${report.skipped.length}`);
    for (const item of report.skipped) {
      console.log(`  ${item.blockedIdentifier ?? item.blockedIssueId} ← ${item.removedBlockerIdentifiers.join(", ")} — ${item.reason}`);
    }
    console.log(`- other backlog blockers kept (not identifiable reminders, may be real prerequisites): ${report.unclassified.length}`);
    for (const entry of report.unclassified) {
      console.log(`  ${entry.blockedIdentifier ?? entry.blockedIssueId} ← ${entry.blockerIdentifier ?? entry.blockerIssueId} «${entry.blockerTitle}»`);
    }
    console.log(`- human requests left to the human-request migration (AGE-8326): ${report.humanRequests.length}`);
    for (const entry of report.humanRequests) {
      console.log(`  ${entry.blockedIdentifier ?? entry.blockedIssueId} ← ${entry.blockerIdentifier ?? entry.blockerIssueId} «${entry.blockerTitle}»`);
    }
  }
  await db.$client.end({ timeout: 5 });
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Backlog blocker migration failed: ${message}`);
  process.exitCode = 1;
});
