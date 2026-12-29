import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { PROJECT_REPOSITORIES_DIR } from "@paperclipai/adapter-utils/git-workspace-sync";
import { logActivity as logActivityEntry } from "./activity-log.js";
import type { Db } from "@paperclipai/db";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { removeTaskDirectoryTree, shortSiblingName } from "./isolated-task-directory-snapshot.js";

/** Re-exported so tests can spy on the single logging seam. */
export const logActivity = logActivityEntry;

const execFileAsync = promisify(execFile);

/**
 * Per-task workspace isolation (AGE-10967).
 *
 * With `enablePerTaskWorkspaces` on, every task run resolves to the task's
 * own directory (`isolated-workspaces/<companyId>/<issueId>`) instead of the
 * shared agent/project checkout, and closing the task cleans that directory
 * up: removed when it holds no unsaved work, kept and flagged when it does.
 * The resolver gate lives in `heartbeat/workspaces.ts`; this module owns the
 * close-time cleanup so the policy (never touch unsaved work) is testable in
 * isolation.
 */

export const PER_TASK_WORKSPACE_CLEANUP_REASON = "per-task workspace close cleanup";

/** Outcome of the close-time cleanup for one task directory. */
export type PerTaskWorkspaceCleanupOutcome =
  /** Directory removed: it was absent or held no unsaved work. */
  | "removed"
  /** Directory kept because it holds unsaved work; flagged in the activity log. */
  | "flagged_dirty"
  /** Cleanup failed; the directory is untouched and the failure was logged. */
  | "failed";

/** `dirty` when the tree holds files a plain delete would lose. */
export async function inspectTaskWorkspaceDirt(root: string): Promise<"absent" | "clean" | "dirty"> {
  const stat = await fs.lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return "absent";
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("unsafe_task_directory");
  // Git worktrees created by the isolation resolver are nested under the
  // task directory. Any repository with uncommitted changes makes the tree
  // dirty; a repository without any is still empty scaffolding and counts as
  // clean, matching the plain-directory rule below.
  const repositories = await findTaskWorkspaceRepositories(root);
  for (const repository of repositories) {
    const status = await execFileAsync("git", ["-C", repository, "status", "--porcelain"], { timeout: 30_000 })
      .then((result) => result.stdout.trim())
      .catch(() => null);
    if (status) return "dirty";
  }
  const entries = await fs.readdir(root);
  // The resolver scaffolds the repository directory (".paperclip-repositories")
  // inside every isolated workspace, so its presence alone is not unsaved work:
  // repositories found above were clean, and any other leftover counts as dirty.
  const meaningful = entries.filter(entry => entry !== PROJECT_REPOSITORIES_DIR);
  return meaningful.length === 0 ? "clean" : "dirty";
}

async function findTaskWorkspaceRepositories(root: string): Promise<string[]> {
  const found: string[] = [];
  if (await fs.lstat(path.join(root, ".git")).catch(() => null)) found.push(root);
  const nested = path.join(root, PROJECT_REPOSITORIES_DIR);
  const entries = await fs.readdir(nested, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (await fs.lstat(path.join(nested, entry.name, ".git")).catch(() => null)) {
      found.push(path.join(nested, entry.name));
    }
  }
  return found;
}

/**
 * Clean up one task directory after the task closed (`done`/`cancelled`).
 *
 * - absent directory: `removed`, nothing else.
 * - clean directory (empty, or git trees with no uncommitted changes): moved
 *   to a short-lived trash sibling and deleted, same as the retention sweep.
 * - dirty directory: kept untouched and flagged once in the activity log so
 *   the operator can recover the work; never deleted here.
 *
 * Failures are logged and reported; they never propagate into the issue
 * transaction that closed the task.
 */
export async function cleanupPerTaskWorkspaceOnClose(input: {
  db: Db;
  companyId: string;
  issueId: string;
  /** Test seam: defaults to the instance root the resolver materializes. */
  root?: string;
  now?: Date;
}): Promise<{ outcome: PerTaskWorkspaceCleanupOutcome; cwd: string; detail?: string }> {
  const root = input.root ?? resolvePaperclipInstanceRoot();
  const cwd = path.join(root, "isolated-workspaces", input.companyId, input.issueId);
  let outcome: PerTaskWorkspaceCleanupOutcome;
  let detail: string | undefined;
  try {
    const dirt = await inspectTaskWorkspaceDirt(cwd);
    if (dirt === "dirty") {
      outcome = "flagged_dirty";
      detail = `Task workspace "${cwd}" holds unsaved changes and was kept.`;
      await logActivity.call(null, input.db, {
        companyId: input.companyId,
        actorType: "system",
        actorId: "per_task_workspace_cleanup",
        action: "execution_workspace.task_directory_dirty_flagged",
        entityType: "issue",
        entityId: input.issueId,
        issueId: input.issueId,
        details: { sourceIssueId: input.issueId, cwd, cleanupReason: PER_TASK_WORKSPACE_CLEANUP_REASON },
      });
    } else if (dirt === "clean") {
      const trash = shortSiblingName(cwd, ".expired-");
      await fs.rename(cwd, trash);
      await removeTaskDirectoryTree(trash);
      outcome = "removed";
    } else {
      outcome = "removed";
    }
  } catch (error) {
    outcome = "failed";
    detail = error instanceof Error ? error.message : String(error);
  }
  if (outcome === "failed") {
    // The cleanup is best-effort: the periodic retention sweep retries what
    // this close-time pass could not finish.
    try {
      await logActivity.call(null, input.db, {
        companyId: input.companyId,
        actorType: "system",
        actorId: "per_task_workspace_cleanup",
        action: "execution_workspace.task_directory_cleanup_failed",
        entityType: "issue",
        entityId: input.issueId,
        issueId: input.issueId,
        details: { sourceIssueId: input.issueId, cwd, cleanupReason: PER_TASK_WORKSPACE_CLEANUP_REASON, detail },
      });
    } catch {
      // Activity logging must not mask the original failure.
    }
  }
  return { outcome, cwd, detail };
}