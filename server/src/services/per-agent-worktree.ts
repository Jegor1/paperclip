import path from "node:path";
import { executionWorkspaces, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";

/** Workspace metadata of a worktree that belongs to an agent and outlives its tasks. */
export const PER_AGENT_WORKTREE_METADATA_KEY = "perAgentWorktree";

export function isPerAgentBranchTemplate(template: unknown): boolean {
  return typeof template === "string" && /\{\{\s*agent\./.test(template);
}

export function readPerAgentWorktreeOwner(metadata: Record<string, unknown> | null | undefined): string | null {
  const value = metadata?.[PER_AGENT_WORKTREE_METADATA_KEY];
  const agentId = value && typeof value === "object" ? (value as { agentId?: unknown }).agentId : null;
  return typeof agentId === "string" && agentId.length > 0 ? agentId : null;
}

export type WorktreeRetentionReason = "per_agent_worktree" | "shared_worktree" | "active_run";

/**
 * Why the files of a task worktree must stay on disk, or null when cleanup,
 * compaction and expiration may remove them. Closing the workspace row is
 * always allowed; this covers only the directory.
 */
export async function worktreeRetentionReason(
  db: Pick<Db, "select"> | null | undefined,
  workspace: {
    id: string;
    companyId: string;
    providerType: string;
    cwd: string | null;
    providerRef: string | null;
    metadata?: unknown;
  },
): Promise<WorktreeRetentionReason | null> {
  if (workspace.providerType !== "git_worktree") return null;
  if (readPerAgentWorktreeOwner(workspace.metadata as Record<string, unknown> | null)) return "per_agent_worktree";
  const worktreePath = workspace.providerRef ?? workspace.cwd;
  if (!db || !worktreePath) return null;
  const paths = [...new Set([worktreePath, path.resolve(worktreePath)])];
  const samePath = and(
    eq(executionWorkspaces.companyId, workspace.companyId),
    or(inArray(executionWorkspaces.cwd, paths), inArray(executionWorkspaces.providerRef, paths)),
  );
  const [shared] = await db
    .select({ id: executionWorkspaces.id })
    .from(executionWorkspaces)
    .where(and(samePath, ne(executionWorkspaces.id, workspace.id), ne(executionWorkspaces.status, "archived")))
    .limit(1);
  if (shared) return "shared_worktree";
  // Archived rows of this path can still have tasks bound to them.
  const [live] = await db
    .select({ id: heartbeatRuns.id })
    .from(executionWorkspaces)
    .innerJoin(issues, and(
      eq(issues.companyId, executionWorkspaces.companyId),
      eq(issues.executionWorkspaceId, executionWorkspaces.id),
    ))
    .innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.companyId, issues.companyId),
      sql`(${heartbeatRuns.id} = ${issues.checkoutRunId} OR ${heartbeatRuns.id} = ${issues.executionRunId}
        OR ${heartbeatRuns.issueId} = ${issues.id})`,
    ))
    .where(and(samePath, inArray(heartbeatRuns.status, ["queued", "running"])))
    .limit(1);
  return live ? "active_run" : null;
}
