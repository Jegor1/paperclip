import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  executionWorkspaceRepositories, executionWorkspaces, issueComments, issues, projects, projectWorkspaces,
  heartbeatRuns,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { assertRunSourcesUnchanged, resolveRunSources } from "./github-app-run-sources.js";
import { prepareProjectRepositoryWorkspaces } from "./workspaces.js";
import { createGitHubAppRunAttestor } from "../github-app-run-attestation.js";

const manifestFor = (companyId: string, agentId: string) => ({ version: 1, repositories: {
  "Example/notetaker": { apps: { "agenzia-qa": {
    app_id: 101, installation_id: 201,
    permissions: { actions: "read", checks: "read" }, agents: [{ company_id: companyId, agent_id: agentId }],
  } } },
} });

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("GitHub App run source DB preflight", () => {
  let started: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    started = await startEmbeddedPostgresTestDatabase("github-app-source-preflight-");
    db = createDb(started.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await started?.cleanup();
  });

  it("uses the active reused binding and rejects added inventory and drift before acquisition", async () => {
    const companyId = randomUUID(), projectId = randomUUID(), issueId = randomUUID(), originId = randomUUID(), agentId = randomUUID();
    const oldId = randomUUID(), currentId = randomUUID(), boundId = randomUUID();
    const oldUrl = "https://github.com/Example/notetaker.git";
    await db.insert(companies).values({ id: companyId, name: "Fixture", issuePrefix: `G${companyId.slice(0, 6)}` });
    await db.insert(projects).values({ id: projectId, companyId, name: "Fixture project" });
    await db.insert(projectWorkspaces).values([
      { id: oldId, companyId, projectId, name: "bound-old", sourceType: "git_repo", repoUrl: oldUrl, isPrimary: false },
      { id: currentId, companyId, projectId, name: "current-primary", repoUrl: null, isPrimary: true },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, projectId,
      projectWorkspaceId: currentId, title: "Fixture task" });
    await db.insert(issues).values({ id: originId, companyId, projectId,
      projectWorkspaceId: oldId, title: "Original task" });
    await db.insert(executionWorkspaces).values({ id: boundId, companyId, projectId,
      projectWorkspaceId: oldId, sourceIssueId: originId, name: "Retained worktree",
      mode: "isolated_workspace", strategyType: "git_worktree", repoUrl: oldUrl });
    await db.update(issues).set({ executionWorkspaceId: boundId, workspaceBindingRevision: 1 })
      .where(eq(issues.id, issueId));
    await db.update(issues).set({ executionWorkspaceId: boundId })
      .where(eq(issues.id, originId));
    const input = { companyId, issueId, agentId, manifest: manifestFor(companyId, agentId) };
    const selected = await resolveRunSources(db, input);
    expect(selected.workspaceId).toBe(oldId);
    expect(selected.executionWorkspaceId).toBe(boundId);
    await expect(resolveRunSources(db, { ...input, agentId: randomUUID() }))
      .rejects.toThrow("unique route");
    await db.update(executionWorkspaces).set({ sourceIssueId: issueId }).where(eq(executionWorkspaces.id, boundId));
    expect((await resolveRunSources(db, input)).workspaceId).toBe(oldId);
    await expect(assertRunSourcesUnchanged(db, { companyId, issueId, selected })).rejects.toThrow("changed");
    await db.update(executionWorkspaces).set({ sourceIssueId: originId }).where(eq(executionWorkspaces.id, boundId));
    const runId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "QA Fixture", role: "engineer", adapterType: "process" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId,
      status: "running", runtimeMode: "legacy" });
    const attest = createGitHubAppRunAttestor(db, { companyId, agentId, runId, issueId, selected });
    await expect(attest()).resolves.toBe(selected.route);
    await db.update(issues).set({ executionWorkspaceId: null }).where(eq(issues.id, originId));
    await expect(resolveRunSources(db, input)).rejects.toThrow("binding is missing or changed");
    await db.update(issues).set({ executionWorkspaceId: boundId }).where(eq(issues.id, originId));
    await expect(resolveRunSources(db, { ...input, companyId: randomUUID() }))
      .rejects.toThrow("no configured project");
    await expect(assertRunSourcesUnchanged(db, { companyId, issueId, selected })).resolves.toBeUndefined();
    await db.insert(issueComments).values({ companyId, issueId, body: `Also see [Project](project://${randomUUID()})` });
    await expect(resolveRunSources(db, input)).rejects.toThrow("exactly one configured project repository");
    await db.delete(issueComments).where(eq(issueComments.issueId, issueId));
    const resolveGitAuth = vi.fn(async () => null);
    await expect(prepareProjectRepositoryWorkspaces({ cwd: "/missing-fixture-directory",
      anchorRepoUrl: oldUrl, workspaces: [
        { id: oldId, repoUrl: oldUrl, repoRef: null },
        { id: currentId, repoUrl: "https://github.com/Example/paperclip", repoRef: null },
      ], expectedGitHubAppSource: selected, resolveGitAuth })).rejects.toThrow("changed");
    expect(resolveGitAuth).not.toHaveBeenCalled();

    await db.update(projectWorkspaces).set({ repoUrl: "https://github.com/Example/paperclip" })
      .where(eq(projectWorkspaces.id, currentId));
    await expect(resolveRunSources(db, input)).rejects.toThrow("exactly one repository");
    await db.update(projectWorkspaces).set({ repoUrl: null }).where(eq(projectWorkspaces.id, currentId));

    await db.update(projectWorkspaces).set({ cwd: "/fixture/second-local-source" })
      .where(eq(projectWorkspaces.id, currentId));
    await expect(resolveRunSources(db, input)).rejects.toThrow("exactly one repository");
    await db.update(projectWorkspaces).set({ cwd: null }).where(eq(projectWorkspaces.id, currentId));
    await db.update(projectWorkspaces).set({ metadata: { githubRepositoryUrl: "https://github.com/Example/paperclip" } })
      .where(eq(projectWorkspaces.id, currentId));
    await expect(resolveRunSources(db, input)).rejects.toThrow("exactly one repository");
    await db.update(projectWorkspaces).set({ metadata: null }).where(eq(projectWorkspaces.id, currentId));
    await db.update(projectWorkspaces).set({ cwd: "/fixture/writable-checkout" })
      .where(eq(projectWorkspaces.id, oldId));
    await expect(resolveRunSources(db, input)).rejects.toThrow("source is missing or changed");
    await db.update(projectWorkspaces).set({ cwd: null }).where(eq(projectWorkspaces.id, oldId));

    await db.insert(executionWorkspaceRepositories).values({ companyId, executionWorkspaceId: boundId,
      repositoryIdentity: "https://github.com/Example/paperclip", repoUrl: "https://github.com/Example/paperclip",
      relativePath: ".paperclip-repositories/other", requestKey: randomUUID() });
    await expect(assertRunSourcesUnchanged(db, { companyId, issueId, selected })).rejects.toThrow("changed");
    await db.delete(executionWorkspaceRepositories).where(eq(executionWorkspaceRepositories.executionWorkspaceId, boundId));
    await db.update(issues).set({ workspaceBindingRevision: 2 }).where(eq(issues.id, issueId));
    await expect(assertRunSourcesUnchanged(db, { companyId, issueId, selected })).rejects.toThrow("changed");
    await expect(attest()).rejects.toThrow("changed");
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    await expect(attest()).rejects.toThrow("active run");
  });

  it("selects a new workspace from the task source and rejects an unmapped source", async () => {
    const companyId = randomUUID(), projectId = randomUUID(), issueId = randomUUID(), agentId = randomUUID();
    const sourceId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "New fixture", issuePrefix: `N${companyId.slice(0, 6)}` });
    await db.insert(projects).values({ id: projectId, companyId, name: "New project" });
    await db.insert(projectWorkspaces).values({ id: sourceId, companyId, projectId,
      name: "Selected", sourceType: "git_repo", repoUrl: "https://github.com/Example/notetaker.git" });
    await db.insert(issues).values({ id: issueId, companyId, projectId, projectWorkspaceId: sourceId,
      workspaceSelection: { version: 1, source: "explicit", selection: {
        kind: "configured_source", projectWorkspaceId: sourceId, mode: "managed_isolated" } },
      title: "New workspace fixture" });
    const input = { companyId, issueId, agentId, manifest: manifestFor(companyId, agentId) };
    expect((await resolveRunSources(db, input)).workspaceId).toBe(sourceId);
    await db.update(projectWorkspaces).set({ repoUrl: null }).where(eq(projectWorkspaces.id, sourceId));
    await expect(resolveRunSources(db, input)).rejects.toThrow("missing or changed");
    await db.update(projectWorkspaces).set({ repoUrl: "https://github.com/Example/unknown" })
      .where(eq(projectWorkspaces.id, sourceId));
    await expect(resolveRunSources(db, input)).rejects.toThrow("not mapped");
  });
});
