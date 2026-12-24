import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { blockedOrphanRepairService, repairExitCode } from "../server/src/services/blocked-orphan-repair.js";
import { heartbeatService } from "../server/src/services/heartbeat.js";

/**
 * Moves `blocked` tasks with no way out back to `todo` and wakes the agent
 * assignee once per task (AGE-8414).
 *   pnpm blockers:repair-orphans                 preview only (default)
 *   pnpm blockers:repair-orphans --apply         write changes
 *   pnpm blockers:repair-orphans --company <id>  limit to one company
 *   pnpm blockers:repair-orphans --json          machine-readable report
 * Safe to run more than once: a second run finds no orphan.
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
  const repair = blockedOrphanRepairService(db, { heartbeat: heartbeatService(db) });
  const report = apply ? await repair.apply({ companyId }) : await repair.preview({ companyId });

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${apply ? "APPLIED" : "PREVIEW (no changes; add --apply)"}: ${report.blockedTotal} blocked tasks`);
    console.log(`- with a valid path (left untouched): ${report.withPath} ${JSON.stringify(report.withPathByKind)}`);
    console.log(`- orphans ${apply ? "moved to todo" : "to move to todo"}: ${report.orphans.length}`);
    for (const orphan of report.orphans) {
      const owner = orphan.assigneeAgentId ? `agent ${orphan.assigneeAgentId}` : orphan.assigneeUserId ? `user ${orphan.assigneeUserId} (no wake)` : "unassigned (no wake)";
      console.log(`  ${orphan.identifier ?? orphan.issueId} «${orphan.title}» — ${owner}; blocked since ${orphan.blockedSince ?? "unknown"}`);
    }
    if (apply) console.log(`- wakes queued: ${report.wakesQueued}; not queued (retried next run): ${report.wakesFailed}`);
    console.log(`- repaired tasks still owed a wake: ${report.pendingWakes}${report.pendingWakes ? " (run --apply again)" : ""}`);
  }
  // Same exit code for text and --json: 2 when --apply leaves wakes owed.
  process.exitCode = repairExitCode(report);
  await db.$client.end({ timeout: 5 });
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Blocked orphan repair failed: ${message}`);
  process.exitCode = 1;
});
