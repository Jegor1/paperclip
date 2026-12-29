import path from "node:path";
import { agents, executionWorkspaces, heartbeatRuns, issues, projects, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { HttpError } from "../errors.js";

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
  // An open row is a reaper candidate of its own: it takes over the directory.
  const [shared] = await db
    .select({ id: executionWorkspaces.id })
    .from(executionWorkspaces)
    .where(and(samePath, ne(executionWorkspaces.id, workspace.id),
      notInArray(executionWorkspaces.status, ["archived", "cleanup_failed"])))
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

export const WORKTREE_IN_USE_CODE = "worktree_in_use";

export class PerAgentWorktreeBusy extends HttpError {
  constructor(readonly runId: string) {
    super(409, "Another run of this agent is working in its worktree of this project.");
    this.name = "PerAgentWorktreeBusy";
  }
}

/**
 * An agent has one worktree per project, so it runs one task of that project at
 * a time. Call inside the claim transaction, under the agent's admission lock.
 */
export async function assertPerAgentWorktreeFree(
  tx: Pick<Db, "select">,
  run: { id: string; companyId: string; agentId: string; contextSnapshot: unknown },
  replacedRunIds: string[],
): Promise<void> {
  const context = (run.contextSnapshot ?? {}) as { issueId?: unknown };
  if (typeof context.issueId !== "string" || !isUuidLike(context.issueId)) return;
  const [task] = await tx
    .select({
      projectId: issues.projectId,
      settings: issues.executionWorkspaceSettings,
      policy: projects.executionWorkspacePolicy,
      adapterConfig: agents.adapterConfig,
    })
    .from(issues)
    .innerJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, issues.companyId)))
    .innerJoin(agents, and(eq(agents.id, run.agentId), eq(agents.companyId, issues.companyId)))
    .where(and(eq(issues.id, context.issueId), eq(issues.companyId, run.companyId)));
  if (!task?.projectId) return;
  const template = [task.settings, task.policy, task.adapterConfig]
    .map(source => (source as { workspaceStrategy?: { branchTemplate?: unknown } } | null)?.workspaceStrategy?.branchTemplate)
    .find(value => typeof value === "string");
  if (!isPerAgentBranchTemplate(template)) return;
  const [running] = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .innerJoin(issues, and(
      eq(issues.companyId, heartbeatRuns.companyId),
      sql`${issues.id}::text = coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.issueId}::text)`,
    ))
    .where(and(
      eq(heartbeatRuns.companyId, run.companyId),
      eq(heartbeatRuns.agentId, run.agentId),
      eq(heartbeatRuns.status, "running"),
      notInArray(heartbeatRuns.id, replacedRunIds),
      eq(issues.projectId, task.projectId),
    ))
    .limit(1);
  if (running) throw new PerAgentWorktreeBusy(running.id);
}
