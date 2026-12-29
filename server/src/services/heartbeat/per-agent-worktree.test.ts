import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { agents, environmentLeases, executionWorkspaces, heartbeatRuns, issues, projects } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { environmentService } from "../environments.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { isGitWorkspaceExpirationEligible } from "../git-workspace-expiration.js";
import { instanceSettingsService } from "../instance-settings.js";
import { cleanupExecutionWorkspaceArtifacts } from "../workspace-runtime.js";
import { selectHeartbeatEnvironment } from "./environment-selection.js";
import { assertNoExternalOverlapAndRunSlotFree } from "./run-slot-admission.js";
import { prepareHeartbeatWorkspace, type HeartbeatWorkspacePreparationInput } from "./workspace-preparation.js";
import {
  database,
  db,
  externalDatabaseUrl,
  fixture,
  home,
  readIssue,
  reuse,
  support,
  useWorkspacePreparationHarness,
} from "./__tests__/workspace-preparation-harness.js";

const execFile = promisify(execFileCallback);
const git = async (cwd: string, ...args: string[]) => (await execFile("git", ["-C", cwd, ...args])).stdout.trim();
const exists = (path: string) => access(path).then(() => true, () => false);
const PER_AGENT = "agente/{{agent.name}}";

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function setup(branchTemplate = PER_AGENT) {
  const value = await fixture(true);
  const remote = join(home, `${value.issue.id}.git`);
  await execFile("git", ["init", "--bare", "--initial-branch=main", remote]);
  await writeFile(join(value.source, ".gitignore"), "node_modules/\n");
  await git(value.source, "add", ".gitignore");
  await git(value.source, "commit", "-m", "Ignore dependencies");
  await git(value.source, "remote", "add", "origin", remote);
  await git(value.source, "push", "origin", "main");
  await git(value.source, "fetch", "origin");
  value.input.config.mergedConfig = { workspaceStrategy: { type: "git_worktree", baseRef: "origin/main", branchTemplate } };
  return value;
}

async function newRun(input: HeartbeatWorkspacePreparationInput, agentId: string, issueId: string) {
  const [run] = await db.insert(heartbeatRuns).values({ companyId: input.run.companyId, agentId,
    issueId, scopeKind: "issue", status: "running", runtimeMode: "legacy" }).returning();
  input.run = run;
}

async function secondIssue(value: Fixture) {
  const { input, issue } = value;
  const [second] = await db.insert(issues).values({ companyId: issue.companyId, title: "Another task", identifier: "WSP-2",
    projectId: issue.projectId, projectWorkspaceId: issue.projectWorkspaceId, assigneeAgentId: input.agent.id }).returning();
  input.task.issueRef = second;
  input.task.issueId = second.id;
  input.task.context = { issueId: second.id, projectId: issue.projectId };
  await newRun(input, input.agent.id, second.id);
  return second;
}

/** Everything the reaper needs to treat the task as finished long ago. */
async function finish(value: Fixture) {
  const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  await db.update(issues).set({ status: "done", completedAt: past, updatedAt: past });
  await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: past });
  await db.update(environmentLeases).set({ status: "expired", cleanupStatus: "success", releasedAt: past });
  return value;
}

async function selectAs(input: HeartbeatWorkspacePreparationInput, agent: typeof agents.$inferSelect) {
  const current = await readIssue(input.task.issueId!);
  await newRun(input, agent.id, current.id);
  input.agent = agent;
  const selection = await selectHeartbeatEnvironment(db, {
    run: input.run,
    agent,
    task: { issueRef: current, issueContext: current, issueId: current.id, context: input.task.context,
      executionProjectId: current.projectId, workspaceProjectContext: { hasWorkspace: true }, boundSourceWorkspace: null,
      hasSelectedWorkspaceSource: false, taskWorkspaceIntent: null, responsibleUserId: null },
    policy: input.policy,
    config: { config: {}, sourceWorkspaceConfig: input.config.mergedConfig, issueAssigneeOverrides: null },
    services: { environmentsSvc: environmentService(db), executionWorkspacesSvc: executionWorkspaceService(db),
      instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: async () => null,
      findExecutionWorkspaceHolder: async () => null },
  });
  input.task.issueRef = current;
  input.reuse.existingExecutionWorkspace = selection.existingExecutionWorkspace;
  input.reuse.reusableExistingExecutionWorkspace = selection.reusableExistingExecutionWorkspace;
  input.reuse.requestedShouldReuseExisting = selection.requestedShouldReuseExisting;
  input.reuse.workspaceReuseRequest = selection.workspaceReuseRequest;
  return selection;
}

const cleanup = (value: Fixture, workspace: typeof executionWorkspaces.$inferSelect | any) =>
  cleanupExecutionWorkspaceArtifacts({ db, workspace, projectWorkspace: { cwd: value.source, cleanupCommand: null },
    runCleanupCommands: false });

describe.skipIf(!support.supported && !externalDatabaseUrl)("one git worktree per agent", () => {
  useWorkspacePreparationHarness();

  it("resolves two tasks of one agent to one worktree and never resets a dirty tree", async () => {
    const value = await setup();
    const { input, source } = value;
    const first = await prepareHeartbeatWorkspace(db, input);
    const cwd = first.executionWorkspace.cwd;
    expect(first.executionWorkspace.branchName).toBe("agente/Workspace-agent");
    const head = await git(cwd, "rev-parse", "HEAD");
    await writeFile(join(cwd, "README.md"), "work in progress\n");
    await writeFile(join(cwd, "untracked.txt"), "keep me\n");
    await writeFile(join(source, "later.txt"), "base moved\n");
    await git(source, "add", "later.txt");
    await git(source, "commit", "-m", "Base moved");
    await git(source, "push", "origin", "main");

    const second = await secondIssue(value);
    const prepared = await prepareHeartbeatWorkspace(db, input);
    expect(prepared.executionWorkspace.cwd).toBe(cwd);
    expect(prepared.executionWorkspace.branchName).toBe("agente/Workspace-agent");
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(head);
    expect(await readFile(join(cwd, "README.md"), "utf8")).toBe("work in progress\n");
    expect(await readFile(join(cwd, "untracked.txt"), "utf8")).toBe("keep me\n");

    // The restore path of the same task does not reset it either.
    await reuse(input, prepared.persistedExecutionWorkspace!);
    await prepareHeartbeatWorkspace(db, input);
    expect(await readFile(join(cwd, "untracked.txt"), "utf8")).toBe("keep me\n");
    expect((await readIssue(second.id)).executionWorkspaceId).toBe(prepared.persistedExecutionWorkspace!.id);
  }, 60_000);

  it("runs a reassigned task in the worktree of the agent that runs it", async () => {
    const value = await setup();
    const { input, issue } = value;
    const author = input.agent;
    const first = await prepareHeartbeatWorkspace(db, input);
    await writeFile(join(first.executionWorkspace.cwd, "author.txt"), "author work\n");

    const same = await selectAs(input, author);
    expect(same.reusableExistingExecutionWorkspace?.id).toBe(first.persistedExecutionWorkspace!.id);

    const [lead] = await db.insert(agents).values({ companyId: issue.companyId, name: "Tech Lead",
      status: "running", adapterType: "process" }).returning();
    await db.update(issues).set({ assigneeAgentId: lead.id }).where(eq(issues.id, issue.id));
    const foreign = await selectAs(input, lead);
    expect(foreign.reusableExistingExecutionWorkspace).toBeNull();
    expect(foreign.existingExecutionWorkspace).toBeNull();
    const prepared = await prepareHeartbeatWorkspace(db, input);
    expect(prepared.executionWorkspace.branchName).toBe("agente/Tech-Lead");
    expect(prepared.executionWorkspace.cwd).not.toBe(first.executionWorkspace.cwd);
    expect(await exists(join(prepared.executionWorkspace.cwd, "author.txt"))).toBe(false);
    expect(await readFile(join(first.executionWorkspace.cwd, "author.txt"), "utf8")).toBe("author work\n");
    expect((await readIssue(issue.id)).executionWorkspaceId).toBe(prepared.persistedExecutionWorkspace!.id);
  }, 60_000);

  it("gives a visiting agent its own worktree and the assignee its own again", async () => {
    const value = await setup();
    const { input, issue } = value;
    const author = input.agent;
    const first = await prepareHeartbeatWorkspace(db, input);
    const [visitor] = await db.insert(agents).values({ companyId: issue.companyId, name: "Visitor",
      status: "running", adapterType: "process" }).returning();
    input.task.wasIssueAssignee = false;
    await selectAs(input, visitor);
    const visit = await prepareHeartbeatWorkspace(db, input);
    expect(visit.executionWorkspace.branchName).toBe("agente/Visitor");

    input.task.wasIssueAssignee = true;
    await selectAs(input, author);
    const back = await prepareHeartbeatWorkspace(db, input);
    expect(back.executionWorkspace.cwd).toBe(first.executionWorkspace.cwd);
    expect(back.executionWorkspace.branchName).toBe("agente/Workspace-agent");
  }, 60_000);

  it("keeps a completion review on the worktree that holds the submitted work", async () => {
    const value = await setup();
    const { input, issue } = value;
    const first = await prepareHeartbeatWorkspace(db, input);
    const [reviewer] = await db.insert(agents).values({ companyId: issue.companyId, name: "Reviewer",
      status: "running", adapterType: "process" }).returning();
    input.task.context = { ...input.task.context, nativeReviewInteractionId: randomUUID(), nativeReviewDecisionId: randomUUID() };
    const selection = await selectAs(input, reviewer);
    expect(selection.existingExecutionWorkspace?.id).toBe(first.persistedExecutionWorkspace!.id);
  }, 60_000);

  it("never removes a per-agent worktree from disk", async () => {
    const value = await setup();
    const first = await prepareHeartbeatWorkspace(db, value.input);
    await finish(value);
    const result = await cleanup(value, first.persistedExecutionWorkspace!);
    expect(result.cleaned).toBe(true);
    expect(await exists(first.executionWorkspace.cwd)).toBe(true);
    expect(await git(value.source, "branch", "--list", "agente/Workspace-agent")).toContain("agente/Workspace-agent");
  }, 60_000);

  it("never removes a worktree that another live workspace row uses", async () => {
    const value = await setup("shared-branch");
    const first = await prepareHeartbeatWorkspace(db, value.input);
    await secondIssue(value);
    const second = await prepareHeartbeatWorkspace(db, value.input);
    expect(second.executionWorkspace.cwd).toBe(first.executionWorkspace.cwd);
    await finish(value);
    await cleanup(value, first.persistedExecutionWorkspace!);
    expect(await exists(first.executionWorkspace.cwd)).toBe(true);
  }, 60_000);

  it("never removes a worktree while another task has a live run in it", async () => {
    const value = await setup("shared-branch");
    const first = await prepareHeartbeatWorkspace(db, value.input);
    await secondIssue(value);
    const second = await prepareHeartbeatWorkspace(db, value.input);
    await db.update(executionWorkspaces).set({ status: "archived" })
      .where(eq(executionWorkspaces.id, second.persistedExecutionWorkspace!.id));
    await expect(cleanup(value, first.persistedExecutionWorkspace!)).rejects.toMatchObject({ status: 409 });
    expect(await exists(first.executionWorkspace.cwd)).toBe(true);
    await finish(value);
    await cleanup(value, first.persistedExecutionWorkspace!);
    expect(await exists(first.executionWorkspace.cwd)).toBe(false);
  }, 60_000);

  it.each([[PER_AGENT, true], ["task-{{issue.identifier}}", false]] as const)(
    "reaper with template %s keeps the files: %s", async (template, kept) => {
      const value = await setup(template);
      const first = await prepareHeartbeatWorkspace(db, value.input);
      const cwd = first.executionWorkspace.cwd;
      await mkdir(join(cwd, "node_modules"), { recursive: true });
      await writeFile(join(cwd, "node_modules", "dependency.js"), "x\n");
      await finish(value);
      const workspaceId = first.persistedExecutionWorkspace!.id;
      const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspaceId));
      expect(await db.transaction(tx => isGitWorkspaceExpirationEligible(tx, row, new Date()))).toBe(!kept);

      // Compaction only: the archive is held back by the cooldown.
      const compaction = await executionWorkspaceService(db, { workspaceReaperCooldownDays: 365,
        workspaceCompactionDelayMs: 0 }).sweepTerminalWorkspaces();
      expect(compaction.compacted).toBe(kept ? 0 : 1);
      expect(await exists(join(cwd, "node_modules"))).toBe(kept);

      // Archive: the row closes, the per-agent directory stays.
      const archive = await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces();
      expect(archive.archived).toBe(1);
      expect(await exists(cwd)).toBe(kept);
    }, 60_000);

  async function namedAgent(companyId: string, name: string) {
    const [agent] = await db.insert(agents).values({ companyId, name, status: "running", adapterType: "process",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 3 } } }).returning();
    return agent;
  }

  it("gives agents whose names render alike separate worktrees", async () => {
    const value = await setup();
    const { input, issue } = value;
    input.agent = await namedAgent(issue.companyId, "Merge & Deploy");
    await newRun(input, input.agent.id, issue.id);
    const owner = input.agent;
    const first = await prepareHeartbeatWorkspace(db, input);
    expect(first.executionWorkspace.branchName).toBe("agente/Merge-Deploy");

    input.agent = await namedAgent(issue.companyId, "Merge Deploy");
    await secondIssue(value);
    const other = await prepareHeartbeatWorkspace(db, input);
    expect(other.executionWorkspace.branchName).toBe(`agente/Merge-Deploy-${input.agent.id.slice(0, 8)}`);
    expect(other.executionWorkspace.cwd).not.toBe(first.executionWorkspace.cwd);

    input.agent = owner;
    await newRun(input, owner.id, input.task.issueId!);
    const again = await prepareHeartbeatWorkspace(db, input);
    expect(again.executionWorkspace.cwd).toBe(first.executionWorkspace.cwd);
  }, 60_000);

  /** The agent commits `files`, then `merged` of them reach the base as one squashed commit. */
  async function squashMerge(value: Fixture, files: string[], merged: string[]) {
    const first = await prepareHeartbeatWorkspace(db, value.input);
    const cwd = first.executionWorkspace.cwd;
    for (const file of files) {
      await writeFile(join(cwd, file), `${file}\n`);
      await git(cwd, "add", file);
      await git(cwd, "commit", "-m", `Add ${file}`);
    }
    for (const file of merged) {
      await writeFile(join(value.source, file), `${file}\n`);
      await git(value.source, "add", file);
    }
    await git(value.source, "commit", "-m", "Squashed pull request");
    await git(value.source, "push", "origin", "main");
    return { cwd, head: await git(cwd, "rev-parse", "HEAD"), base: await git(value.source, "rev-parse", "HEAD") };
  }

  it("starts the next task from the base after a squash merge", async () => {
    const value = await setup();
    const { cwd, base } = await squashMerge(value, ["one.txt", "two.txt"], ["one.txt", "two.txt"]);
    await secondIssue(value);
    await prepareHeartbeatWorkspace(db, value.input);
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(base);
  }, 60_000);

  it.each([["partly merged", ["one.txt"], false], ["dirty", ["one.txt", "two.txt"], true]] as const)(
    "keeps a %s branch", async (_label, merged, dirty) => {
      const value = await setup();
      const { cwd, head } = await squashMerge(value, ["one.txt", "two.txt"], [...merged]);
      if (dirty) await writeFile(join(cwd, "draft.txt"), "draft\n");
      await secondIssue(value);
      await prepareHeartbeatWorkspace(db, value.input);
      expect(await git(cwd, "rev-parse", "HEAD")).toBe(head);
    }, 60_000);

  it.each([[PER_AGENT, true], ["task-{{issue.identifier}}", false]] as const)(
    "with template %s admits one run per agent and project: %s", async (branchTemplate, serialised) => {
      const value = await setup(branchTemplate);
      const { input, issue } = value;
      await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 3 } } })
        .where(eq(agents.id, input.agent.id));
      await db.update(projects).set({ executionWorkspacePolicy: { enabled: true,
        workspaceStrategy: { type: "git_worktree", branchTemplate } } }).where(eq(projects.id, issue.projectId!));
      const second = await secondIssue(value);
      const [queued] = await db.insert(heartbeatRuns).values({ companyId: issue.companyId, agentId: input.agent.id,
        issueId: second.id, scopeKind: "issue", status: "queued", runtimeMode: "legacy",
        contextSnapshot: { issueId: second.id } }).returning();
      // The fixture's first run is still running on the first task.
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.issueId, second.id));
      await db.update(heartbeatRuns).set({ status: "queued" }).where(eq(heartbeatRuns.id, queued.id));
      const admit = () => db.transaction(tx => assertNoExternalOverlapAndRunSlotFree(tx, queued));
      if (serialised) await expect(admit()).rejects.toMatchObject({ name: "PerAgentWorktreeBusy" });
      else await expect(admit()).resolves.toBeUndefined();
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.issueId, issue.id));
      await expect(admit()).resolves.toBeUndefined();
    }, 60_000);

  async function liveNeighbour() {
    const value = await setup("shared-branch");
    const first = await prepareHeartbeatWorkspace(db, value.input);
    const second = await secondIssue(value);
    const other = await prepareHeartbeatWorkspace(db, value.input);
    await finish(value);
    await db.update(executionWorkspaces).set({ status: "archived", closedAt: new Date() })
      .where(eq(executionWorkspaces.id, other.persistedExecutionWorkspace!.id));
    await db.update(issues).set({ status: "in_progress", completedAt: null }).where(eq(issues.id, second.id));
    const startRun = () => db.insert(heartbeatRuns).values({ companyId: second.companyId, agentId: value.input.agent.id,
      issueId: second.id, scopeKind: "issue", status: "queued", runtimeMode: "legacy" }).then(() => undefined);
    const status = () => db.select().from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, first.persistedExecutionWorkspace!.id)).then(rows => rows[0].status);
    const endRuns = () => db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() });
    return { cwd: first.executionWorkspace.cwd, startRun, status, endRuns };
  }
  const sweep = (options = {}) => executionWorkspaceService(db, { workspaceReaperCooldownDays: 0, ...options })
    .sweepTerminalWorkspaces();

  it("does not archive and forget a worktree with a queued run", async () => {
    const { cwd, startRun, status, endRuns } = await liveNeighbour();
    await startRun();
    await sweep();
    expect(await status()).toBe("active");
    expect(await exists(cwd)).toBe(true);
    await endRuns();
    await sweep();
    expect(await status()).toBe("archived");
    expect(await exists(cwd)).toBe(false);
  }, 60_000);

  it("reopens the row when a run starts while the reaper is cleaning", async () => {
    const { cwd, startRun, status, endRuns } = await liveNeighbour();
    await sweep({ beforeTerminalWorkspaceCleanup: startRun });
    expect(await status()).toBe("active");
    expect(await exists(cwd)).toBe(true);
    await endRuns();
    await sweep();
    expect(await exists(cwd)).toBe(false);
  }, 60_000);

  it("removes a directory two finished tasks shared", async () => {
    const value = await setup("shared-branch");
    const first = await prepareHeartbeatWorkspace(db, value.input);
    await secondIssue(value);
    await prepareHeartbeatWorkspace(db, value.input);
    await finish(value);
    await sweep();
    await sweep();
    expect(await exists(first.executionWorkspace.cwd)).toBe(false);
  }, 60_000);
});
