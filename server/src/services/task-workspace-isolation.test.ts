import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { agents, Db, projectWorkspaces } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupPerTaskWorkspaceOnClose,
  inspectTaskWorkspaceDirt,
} from "./task-workspace-isolation.js";
import { createHeartbeatWorkspaceResolver } from "./heartbeat/workspaces.js";

const runGit = promisify(execFile);
let testRoot: string;

beforeEach(async () => {
  testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-per-task-workspace-"));
  vi.stubEnv("PAPERCLIP_HOME", testRoot);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "per-task-workspace-test");
  vi.stubEnv("PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC", "false");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(testRoot, { recursive: true, force: true });
});

function agent(id = "agent-one") {
  return { id, companyId: "company-one" } as typeof agents.$inferSelect;
}

function databaseWithResults(...results: unknown[][]) {
  const select = vi.fn(() => {
    const rows = results.shift() ?? [];
    const query = {
      from: () => query,
      where: () => query,
      orderBy: async () => rows,
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return query;
  });
  return { db: { select } as unknown as Db, select };
}

/** Minimal activity-log stand-in: records every call, never touches a database. */
function activityDb() {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    db: {
      // logActivity is imported directly by the module under test; the db here
      // only needs to satisfy the call shape. Assertions read `calls`.
    } as unknown as Db,
  };
}

async function createRepository(parent: string, text: string) {
  const cwd = path.join(testRoot, parent, "repo");
  await fs.mkdir(cwd, { recursive: true });
  await runGit("git", ["init", cwd]);
  await runGit("git", ["-C", cwd, "config", "user.email", "per-task-test@example.com"]);
  await runGit("git", ["-C", cwd, "config", "user.name", "Per Task Test"]);
  await fs.writeFile(path.join(cwd, "README.md"), text);
  await runGit("git", ["-C", cwd, "add", "README.md"]);
  await runGit("git", ["-C", cwd, "commit", "-m", "initial"]);
  return cwd;
}

const COMPANY = "company-one";
const ISSUE_A = "11111111-1111-4111-8111-111111111111";
const ISSUE_B = "22222222-2222-4222-8222-222222222222";

describe("per-task workspace isolation (AGE-10967)", () => {
  it("gives two tasks of one agent different workspaces that share no files", async () => {
    const database = databaseWithResults(
      // issueProjectRef rows for the two concurrent resolutions.
      [{ projectId: "project-one", projectWorkspaceId: null, workspaceSelection: null }],
      [{ projectId: "project-one", projectWorkspaceId: null, workspaceSelection: null }],
      // selectedSource lookups.
      [{ projectId: "project-one" }],
      [{ projectId: "project-one" }],
    );
    const resolver = createHeartbeatWorkspaceResolver(database.db);
    const [first, second] = await Promise.all([
      resolver.resolveWorkspaceForRun(agent(), { issueId: ISSUE_A }, null, { perTaskWorkspaceIsolation: true }),
      resolver.resolveWorkspaceForRun(agent(), { issueId: ISSUE_B }, null, { perTaskWorkspaceIsolation: true }),
    ]);
    expect(first.cwd).not.toBe(second.cwd);
    expect(first.cwd).toContain(path.join("isolated-workspaces", COMPANY, ISSUE_A));
    expect(second.cwd).toContain(path.join("isolated-workspaces", COMPANY, ISSUE_B));
    await fs.writeFile(path.join(first.cwd, "task-a.txt"), "only in task A\n");
    const secondEntries = await fs.readdir(second.cwd);
    expect(secondEntries).not.toContain("task-a.txt");
    const sharedEntries = await fs.readdir(path.join(testRoot, "instances", "per-task-workspace-test", "isolated-workspaces", COMPANY));
    expect(sharedEntries.sort()).toEqual([ISSUE_A, ISSUE_B].sort());
  });

  it("finds the same workspace again on a later run of the same task", async () => {
    const database = databaseWithResults(
      [{ projectId: "project-one", projectWorkspaceId: null, workspaceSelection: null }],
      [{ projectId: "project-one" }],
    );
    const resolver = createHeartbeatWorkspaceResolver(database.db);
    const context = { issueId: ISSUE_A };
    const first = await resolver.resolveWorkspaceForRun(agent(), context, null, { perTaskWorkspaceIsolation: true });
    await fs.writeFile(path.join(first.cwd, "retained.txt"), "kept across runs\n");
    const second = await resolver.resolveWorkspaceForRun(agent(), context, null, { perTaskWorkspaceIsolation: true });
    expect(second.cwd).toBe(first.cwd);
    expect(await fs.readFile(path.join(second.cwd, "retained.txt"), "utf8")).toBe("kept across runs\n");
  });

  it("keeps the shared checkout when the flag is off", async () => {
    const shared = path.join(testRoot, "shared-checkout");
    await fs.mkdir(shared);
    const database = databaseWithResults(
      [{ projectId: "project-one", projectWorkspaceId: "workspace-one", workspaceSelection: null }],
      [{ projectId: "project-one" }],
      [{ id: "workspace-one", projectId: "project-one", companyId: COMPANY, cwd: shared, repoUrl: null, repoRef: null, sourceType: "local_path" }],
    );
    const resolver = createHeartbeatWorkspaceResolver(database.db);
    const result = await resolver.resolveWorkspaceForRun(agent(), { issueId: ISSUE_A }, null, {});
    expect(result.cwd).toBe(shared);
  });

  it("removes the workspace when the closed task left it clean", async () => {
    const cwd = path.join(testRoot, "instances", "per-task-workspace-test", "isolated-workspaces", COMPANY, ISSUE_A);
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(cwd, "committed.txt"), "safe to delete\n");
    const { calls } = activityDb();
    const db = { insert: vi.fn(async () => { throw new Error("activity db unused"); }) } as unknown as Db;
    // Stub the activity logger: the cleanup must flag nothing on a clean tree.
    const isolation = await import("./task-workspace-isolation.js");
    const logSpy = vi.spyOn(isolation, "logActivity").mockResolvedValue({} as never);
    void calls;
    void db;
    const result = await cleanupPerTaskWorkspaceOnClose({ db, companyId: COMPANY, issueId: ISSUE_A });
    expect(result.outcome).toBe("removed");
    await expect(fs.lstat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it("keeps and flags the workspace when the closed task left unsaved changes", async () => {
    const cwd = path.join(testRoot, "instances", "per-task-workspace-test", "isolated-workspaces", COMPANY, ISSUE_B);
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(cwd, "unsaved.txt"), "work in progress\n");
    const isolation = await import("./task-workspace-isolation.js");
    const logSpy = vi.spyOn(isolation, "logActivity").mockResolvedValue({} as never);
    const db = {} as unknown as Db;
    const result = await cleanupPerTaskWorkspaceOnClose({ db, companyId: COMPANY, issueId: ISSUE_B });
    expect(result.outcome).toBe("flagged_dirty");
    expect(await fs.readFile(path.join(cwd, "unsaved.txt"), "utf8")).toBe("work in progress\n");
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0]![1]).toMatchObject({
      action: "execution_workspace.task_directory_dirty_flagged",
      issueId: ISSUE_B,
    });
    logSpy.mockRestore();
  });

  it("classifies a git workspace with uncommitted changes as dirty", async () => {
    const repo = await createRepository("dirty-repo", "committed\n");
    const taskDir = path.join(testRoot, "instances", "per-task-workspace-test", "isolated-workspaces", COMPANY, ISSUE_A);
    const nested = path.join(taskDir, ".paperclip-repositories", "repo");
    await fs.mkdir(path.dirname(nested), { recursive: true });
    await runGit("git", ["clone", repo, nested]);
    expect(await inspectTaskWorkspaceDirt(taskDir)).toBe("clean");
    await fs.writeFile(path.join(nested, "README.md"), "committed\nuncommitted\n");
    expect(await inspectTaskWorkspaceDirt(taskDir)).toBe("dirty");
    // The dirty tree survives the close cleanup.
    const isolation = await import("./task-workspace-isolation.js");
    const logSpy = vi.spyOn(isolation, "logActivity").mockResolvedValue({} as never);
    const result = await cleanupPerTaskWorkspaceOnClose({ db: {} as Db, companyId: COMPANY, issueId: ISSUE_A });
    expect(result.outcome).toBe("flagged_dirty");
    expect(await fs.readFile(path.join(nested, "README.md"), "utf8")).toContain("uncommitted");
    logSpy.mockRestore();
  });

  it("treats a missing workspace as already removed", async () => {
    const isolation = await import("./task-workspace-isolation.js");
    const logSpy = vi.spyOn(isolation, "logActivity").mockResolvedValue({} as never);
    const result = await cleanupPerTaskWorkspaceOnClose({ db: {} as Db, companyId: COMPANY, issueId: ISSUE_B });
    expect(result.outcome).toBe("removed");
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });
});