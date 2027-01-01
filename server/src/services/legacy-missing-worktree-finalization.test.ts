import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issues,
  projects,
  projectWorkspaces,
  workspaceOperations,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { reconcileLegacyMissingWorktreeFinalization } from "./legacy-workspace-finalization-reconciliation.js";

const execFileAsync = promisify(execFile);
const support = await getEmbeddedPostgresTestSupport();

async function git(cwd: string, ...args: string[]) {
  return (await execFileAsync("git", ["-C", cwd, ...args], { cwd })).stdout.trim();
}

describe.skipIf(!support.supported)("legacy missing-worktree finalization reconciliation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const repoRoots = new Set<string>();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("legacy-missing-worktree-finalization-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterEach(async () => {
    await Promise.all([...repoRoots].map(root => fs.rm(root, { recursive: true, force: true })));
    repoRoots.clear();
  });

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function fixture() {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-legacy-finalization-"));
    repoRoots.add(repoRoot);
    await git(repoRoot, "init");
    await git(repoRoot, "config", "user.name", "Paperclip Test");
    await git(repoRoot, "config", "user.email", "test@paperclip.local");
    await fs.writeFile(path.join(repoRoot, "README.md"), "base\n");
    await git(repoRoot, "add", "README.md");
    await git(repoRoot, "commit", "-m", "base");
    await git(repoRoot, "branch", "-M", "main");
    const branchHead = await git(repoRoot, "rev-parse", "HEAD");
    await git(repoRoot, "switch", "-c", "feature/saved");
    await fs.writeFile(path.join(repoRoot, "saved.txt"), "saved work\n");
    await git(repoRoot, "add", "saved.txt");
    await git(repoRoot, "commit", "-m", "saved work");
    const headSha = await git(repoRoot, "rev-parse", "HEAD");
    const treeSha = await git(repoRoot, "rev-parse", "HEAD^{tree}");
    await git(repoRoot, "update-ref", "refs/remotes/origin/agenzia/AGE-5682", headSha);
    await git(repoRoot, "switch", "main");
    await git(repoRoot, "branch", "agenzia/AGE-12639", branchHead);
    await git(repoRoot, "branch", "-D", "feature/saved");

    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const runId = randomUUID();
    const failedOperationId = randomUUID();
    const worktreePath = path.join(repoRoot, "missing-worktree");
    const rescueRef = `refs/paperclip/rescue/${workspaceId}/${runId}`;

    await db.insert(companies).values({ id: companyId, name: "Legacy finalization test", issuePrefix: `T${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Test agent", adapterType: "process", status: "active" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Test project", status: "in_progress" });
    await db.insert(projectWorkspaces).values({ id: projectWorkspaceId, companyId, projectId, name: "Repository", cwd: repoRoot });
    await db.insert(issues).values({ id: issueId, companyId, projectId, projectWorkspaceId,
      title: "Completed work", status: "done", identifier: `TST-${issueId.replaceAll("-", "").slice(0, 12)}` });
    await db.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId,
      authorType: "agent", body: "QA evidence remains attached to the completed task." });
    await db.insert(executionWorkspaces).values({ id: workspaceId, companyId, projectId, projectWorkspaceId,
      sourceIssueId: issueId, name: "agenzia/AGE-12639", mode: "isolated_workspace", strategyType: "git_worktree",
      providerType: "git_worktree", branchName: "agenzia/AGE-12639", cwd: worktreePath, providerRef: worktreePath });
    await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, issueId));
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue",
      status: "failed", runtimeMode: "legacy", startedAt: new Date("2026-12-30T10:58:00Z"),
      finishedAt: new Date("2026-12-30T10:59:44Z"), contextSnapshot: { issueId, executionWorkspaceId: workspaceId } });
    const workspaceValidation = {
      reason: "git_worktree_branch_incoherence",
      sourceIssueId: issueId,
      executionWorkspaceId: workspaceId,
      worktreePath,
      repoRoot,
      expectedBranch: "agenzia/AGE-12639",
      actualBranch: "feature/saved",
      cleanliness: "clean",
      statusEntryCount: 0,
      provenance: { expectedHeadSha: branchHead, actualHeadSha: headSha },
    };
    await db.insert(workspaceOperations).values({ id: failedOperationId, companyId, issueId,
      executionWorkspaceId: workspaceId, heartbeatRunId: runId, phase: "workspace_finalize", status: "failed",
      cwd: worktreePath, metadata: { workspaceValidation }, startedAt: new Date("2026-12-30T10:59:42Z"),
      finishedAt: new Date("2026-12-30T10:59:43Z") });

    const reconcile = () => reconcileLegacyMissingWorktreeFinalization(db, {
      companyId, workspaceId, issueId, runId, failedOperationId, actorId: "local-board",
    });
    return { companyId, issueId, workspaceId, runId, failedOperationId, repoRoot, worktreePath,
      headSha, treeSha, branchHead, rescueRef, workspaceValidation, reconcile };
  }

  it("reconciles a clean terminal failure with server-verified commit, tree and durable rescue ref, idempotently", async () => {
    const f = await fixture();
    await f.reconcile();
    expect(await git(f.repoRoot, "rev-parse", "--verify", f.rescueRef)).toBe(f.headSha);
    expect(await git(f.repoRoot, "rev-parse", "--verify", `${f.headSha}^{tree}`)).toBe(f.treeSha);
    const reconciliations = await db.select().from(workspaceOperations).where(and(
      eq(workspaceOperations.companyId, f.companyId), eq(workspaceOperations.phase, "workspace_finalize_reconciliation")));
    expect(reconciliations).toHaveLength(1);
    expect(reconciliations[0]).toMatchObject({ status: "succeeded", issueId: f.issueId,
      heartbeatRunId: f.runId, executionWorkspaceId: f.workspaceId,
      metadata: { schema: "paperclip.legacy-missing-worktree-finalization.v1",
        sourceOperationId: f.failedOperationId, headSha: f.headSha, treeSha: f.treeSha, rescueRef: f.rescueRef } });
    expect((await db.select().from(workspaceOperations).where(eq(workspaceOperations.id, f.failedOperationId)))[0]?.status).toBe("failed");
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]?.status).toBe("done");
    expect((await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId)))
      .some(comment => comment.body === "QA evidence remains attached to the completed task.")).toBe(true);
    expect(await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId))).not.toHaveLength(0);
    await f.reconcile();
    expect(await db.select().from(workspaceOperations).where(and(
      eq(workspaceOperations.companyId, f.companyId), eq(workspaceOperations.phase, "workspace_finalize_reconciliation")))).toHaveLength(1);
  });

  it("rejects incomplete or dirty failure evidence without creating a reconciliation", async () => {
    const f = await fixture();
    for (const workspaceValidation of [
      { ...f.workspaceValidation, statusEntryCount: null },
      { ...f.workspaceValidation, cleanliness: "dirty", statusEntryCount: 1 },
    ]) {
      await db.update(workspaceOperations).set({ metadata: { workspaceValidation } })
        .where(eq(workspaceOperations.id, f.failedOperationId));
      await expect(f.reconcile()).rejects.toThrow();
    }
    expect(await db.select().from(workspaceOperations).where(and(
      eq(workspaceOperations.companyId, f.companyId), eq(workspaceOperations.phase, "workspace_finalize_reconciliation")))).toHaveLength(0);
  });

  it("rejects a recorded HEAD absent from the repository", async () => {
    const f = await fixture();
    await db.update(workspaceOperations).set({ metadata: { workspaceValidation: {
      ...f.workspaceValidation, provenance: { ...f.workspaceValidation.provenance, actualHeadSha: "a".repeat(40) },
    } } }).where(eq(workspaceOperations.id, f.failedOperationId));
    await expect(f.reconcile()).rejects.toThrow();
    await expect(git(f.repoRoot, "rev-parse", "--verify", f.rescueRef)).rejects.toThrow();
  });

  it("rejects a commit whose recorded tree object is missing", async () => {
    const f = await fixture();
    await fs.rm(path.join(f.repoRoot, ".git", "objects", f.treeSha.slice(0, 2), f.treeSha.slice(2)));
    expect(await git(f.repoRoot, "cat-file", "-t", f.headSha)).toBe("commit");
    await expect(git(f.repoRoot, "cat-file", "-t", f.treeSha)).rejects.toThrow();
    await expect(f.reconcile()).rejects.toThrow();
    await expect(git(f.repoRoot, "rev-parse", "--verify", f.rescueRef)).rejects.toThrow();
  });

  it("rejects mismatched company, run, task, and workspace identities", async () => {
    const f = await fixture();
    for (const patch of [
      { companyId: randomUUID() },
      { runId: randomUUID() },
      { issueId: randomUUID() },
      { workspaceId: randomUUID() },
    ]) {
      await expect(reconcileLegacyMissingWorktreeFinalization(db, {
        companyId: f.companyId, workspaceId: f.workspaceId, issueId: f.issueId,
        runId: f.runId, failedOperationId: f.failedOperationId, actorId: "local-board",
        ...patch,
      })).rejects.toThrow();
    }
    await expect(git(f.repoRoot, "rev-parse", "--verify", f.rescueRef)).rejects.toThrow();
  });

  it("rejects an active run and an incompatible pre-existing rescue ref", async () => {
    const active = await fixture();
    await db.update(heartbeatRuns).set({ status: "running", finishedAt: null }).where(eq(heartbeatRuns.id, active.runId));
    await expect(active.reconcile()).rejects.toThrow();

    const conflict = await fixture();
    await git(conflict.repoRoot, "update-ref", conflict.rescueRef, conflict.branchHead);
    await expect(conflict.reconcile()).rejects.toThrow();
    expect(await git(conflict.repoRoot, "rev-parse", "--verify", conflict.rescueRef)).toBe(conflict.branchHead);
    expect(await db.select().from(workspaceOperations).where(and(
      eq(workspaceOperations.companyId, conflict.companyId), eq(workspaceOperations.phase, "workspace_finalize_reconciliation")))).toHaveLength(0);
  });

  it("rejects a worktree that reappears and an operation superseded by later workspace work", async () => {
    const present = await fixture();
    await fs.mkdir(present.worktreePath);
    await expect(present.reconcile()).rejects.toThrow();

    const superseded = await fixture();
    await db.insert(workspaceOperations).values({ companyId: superseded.companyId,
      issueId: superseded.issueId, heartbeatRunId: superseded.runId,
      executionWorkspaceId: superseded.workspaceId, phase: "worktree_prepare", status: "failed",
      startedAt: new Date("2026-12-30T11:00:00Z"), finishedAt: new Date("2026-12-30T11:00:01Z") });
    await expect(superseded.reconcile()).rejects.toThrow();
    await expect(git(superseded.repoRoot, "rev-parse", "--verify", superseded.rescueRef)).rejects.toThrow();
  });
});
