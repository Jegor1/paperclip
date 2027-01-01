import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { and, desc, eq } from "drizzle-orm";
import {
  executionWorkspaces, heartbeatRuns, issueComments, issues, projectWorkspaces,
  workspaceOperations, type Db,
} from "@paperclipai/db";
import { conflict, notFound, unprocessable } from "../errors.js";
import { persistActivity, publishActivity } from "./activity-log.js";
import { serverGit } from "./server-git.js";

export const LEGACY_MISSING_WORKTREE_RECONCILIATION = "paperclip.legacy-missing-worktree-finalization.v1";
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "timed_out", "cancelled", "interrupted"]);

type Input = {
  companyId: string;
  workspaceId: string;
  issueId: string;
  runId: string;
  failedOperationId: string;
  actorId: string;
};

function evidenceFor(operation: typeof workspaceOperations.$inferSelect, input: Input) {
  const raw = operation.metadata?.workspaceValidation;
  const evidence = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown> : null;
  const provenance = evidence?.provenance;
  const headSha = provenance && typeof provenance === "object" && !Array.isArray(provenance)
    ? (provenance as Record<string, unknown>).actualHeadSha : null;
  if (operation.phase !== "workspace_finalize" || operation.status !== "failed" || !operation.finishedAt
    || operation.metadata?.uncertain === true || operation.metadata?.uncertain === "true"
    || operation.metadata?.saveWork != null
    || !evidence || evidence.reason !== "git_worktree_branch_incoherence"
    || evidence.cleanliness !== "clean" || evidence.statusEntryCount !== 0
    || evidence.sourceIssueId !== input.issueId || evidence.executionWorkspaceId !== input.workspaceId
    || typeof evidence.repoRoot !== "string" || typeof evidence.worktreePath !== "string"
    || typeof headSha !== "string" || !SHA.test(headSha)
    || evidence.inProgressOperation != null) {
    throw unprocessable("Failed finalization lacks complete clean Git evidence");
  }
  return { headSha: headSha.toLowerCase(), repoRoot: evidence.repoRoot, worktreePath: evidence.worktreePath };
}

async function assertWorktreeAbsent(worktreePath: string) {
  try {
    await lstat(worktreePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw conflict("Recorded worktree still exists");
}

async function gitOutput(args: string[], cwd: string) {
  try {
    return (await serverGit(args, { cwd, timeout: 15_000 })).stdout.trim();
  } catch {
    throw unprocessable("Recorded Git commit, tree, or repository could not be verified");
  }
}

export async function reconcileLegacyMissingWorktreeFinalization(db: Db, input: Input) {
  let publication: Awaited<ReturnType<typeof persistActivity>>["publication"] | null = null;
  const result = await db.transaction(async tx => {
    const [workspace] = await tx.select().from(executionWorkspaces).where(and(
      eq(executionWorkspaces.id, input.workspaceId), eq(executionWorkspaces.companyId, input.companyId),
    )).for("update");
    if (!workspace) throw notFound("Execution workspace not found");
    const [issue] = await tx.select({ id: issues.id, status: issues.status,
      executionWorkspaceId: issues.executionWorkspaceId }).from(issues).where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
    )).for("update");
    const [run] = await tx.select({ id: heartbeatRuns.id, issueId: heartbeatRuns.issueId,
      status: heartbeatRuns.status, runtimeMode: heartbeatRuns.runtimeMode,
      finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId),
    )).for("update");
    if (!issue || !run || workspace.sourceIssueId !== issue.id || issue.executionWorkspaceId !== workspace.id
      || run.issueId !== issue.id) throw unprocessable("Company, run, task, and workspace identity do not match");
    if (issue.status !== "done" || run.runtimeMode !== "legacy"
      || !TERMINAL_RUN_STATUSES.has(run.status) || !run.finishedAt) {
      throw conflict("Task must be done and the legacy run terminal");
    }
    if (workspace.providerType !== "git_worktree" || workspace.strategyType !== "git_worktree"
      || !workspace.projectWorkspaceId || !workspace.cwd || !workspace.providerRef
      || path.resolve(workspace.cwd) !== path.resolve(workspace.providerRef)) {
      throw unprocessable("Workspace is not a recorded Git worktree");
    }
    const [failed] = await tx.select().from(workspaceOperations).where(and(
      eq(workspaceOperations.id, input.failedOperationId), eq(workspaceOperations.companyId, input.companyId),
      eq(workspaceOperations.executionWorkspaceId, workspace.id), eq(workspaceOperations.issueId, issue.id),
      eq(workspaceOperations.heartbeatRunId, run.id),
    ));
    if (!failed) throw notFound("Failed finalization operation not found");
    const evidence = evidenceFor(failed, input);
    if (path.resolve(evidence.worktreePath) !== path.resolve(workspace.cwd)) {
      throw unprocessable("Failure evidence names a different worktree");
    }
    const [latest] = await tx.select().from(workspaceOperations).where(and(
      eq(workspaceOperations.companyId, input.companyId), eq(workspaceOperations.executionWorkspaceId, workspace.id),
    )).orderBy(desc(workspaceOperations.startedAt), desc(workspaceOperations.createdAt), desc(workspaceOperations.id)).limit(1);
    if (latest?.phase === "workspace_finalize_reconciliation") {
      if (latest.status === "succeeded" && latest.issueId === issue.id && latest.heartbeatRunId === run.id
        && latest.metadata?.schema === LEGACY_MISSING_WORKTREE_RECONCILIATION
        && latest.metadata?.sourceOperationId === failed.id) return { operation: latest, created: false };
      throw conflict("Workspace has an incompatible reconciliation");
    }
    if (latest?.id !== failed.id) throw conflict("A later workspace operation prevents reconciliation");
    const [projectWorkspace] = await tx.select({ cwd: projectWorkspaces.cwd })
      .from(projectWorkspaces).where(and(eq(projectWorkspaces.id, workspace.projectWorkspaceId),
        eq(projectWorkspaces.companyId, input.companyId)));
    if (!projectWorkspace?.cwd) throw unprocessable("Project repository is unavailable");
    await assertWorktreeAbsent(workspace.cwd);
    let repoRoot: string;
    try { repoRoot = await realpath(projectWorkspace.cwd); }
    catch { throw unprocessable("Project repository is unavailable"); }
    const actualRoot = await gitOutput(["rev-parse", "--show-toplevel"], repoRoot);
    if (path.resolve(actualRoot) !== repoRoot || path.resolve(evidence.repoRoot) !== repoRoot) {
      throw unprocessable("Failure evidence names a different repository");
    }
    if (await gitOutput(["cat-file", "-t", evidence.headSha], repoRoot) !== "commit") {
      throw unprocessable("Recorded HEAD is not a commit");
    }
    const treeSha = await gitOutput(["rev-parse", "--verify", `${evidence.headSha}^{tree}`], repoRoot);
    if (!SHA.test(treeSha) || await gitOutput(["cat-file", "-t", treeSha], repoRoot) !== "tree") {
      throw unprocessable("Recorded commit tree is unavailable");
    }
    const rescueRef = `refs/paperclip/rescue/${workspace.id}/${run.id}`;
    const existing = await serverGit(["rev-parse", "--verify", rescueRef], { cwd: repoRoot, timeout: 15_000 })
      .then(value => value.stdout.trim()).catch(() => null);
    if (existing && existing !== evidence.headSha) throw conflict("Rescue ref points to a different commit");
    if (!existing) {
      try { await serverGit(["update-ref", rescueRef, evidence.headSha, "0".repeat(evidence.headSha.length)], { cwd: repoRoot, timeout: 15_000 }); }
      catch { throw conflict("Could not create an uncontested rescue ref"); }
    }
    if (await gitOutput(["rev-parse", "--verify", rescueRef], repoRoot) !== evidence.headSha) {
      throw conflict("Rescue ref did not retain the recorded HEAD");
    }
    await assertWorktreeAbsent(workspace.cwd);
    const now = new Date();
    const metadata = { schema: LEGACY_MISSING_WORKTREE_RECONCILIATION, sourceOperationId: failed.id,
      source: "recorded_failed_workspace_finalize", outcome: "barrier_reconciled_without_copyback",
      headSha: evidence.headSha, treeSha,
      rescueRef, verifiedAt: now.toISOString(), worktreeAbsent: true };
    const [operation] = await tx.insert(workspaceOperations).values({ companyId: input.companyId,
      executionWorkspaceId: workspace.id, heartbeatRunId: run.id, issueId: issue.id,
      phase: "workspace_finalize_reconciliation", status: "succeeded", metadata,
      startedAt: now, finishedAt: now }).returning();
    await tx.insert(issueComments).values({ companyId: input.companyId, issueId: issue.id,
      authorUserId: input.actorId, authorType: "user",
      body: `Legacy workspace finalization reconciled with server-verified Git evidence. Receipt: ${operation.id}; failed operation: ${failed.id}; HEAD: ${evidence.headSha}; tree: ${treeSha}; rescue ref: ${rescueRef}. The failed finalization remains unchanged.` });
    await tx.update(issues).set({ updatedAt: now }).where(and(
      eq(issues.id, issue.id), eq(issues.companyId, input.companyId)));
    const activity = await persistActivity(tx as unknown as Db, { companyId: input.companyId,
      actorType: "user", actorId: input.actorId, action: "workspace_finalization.reconciled",
      entityType: "workspace_operation", entityId: operation.id, issueId: issue.id, runId: run.id, details: metadata });
    publication = activity.publication;
    return { operation, created: true };
  });
  if (publication) publishActivity(publication);
  return result;
}
