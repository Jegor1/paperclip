import assert from "node:assert/strict";
import { test } from "node:test";
import { repositoryForGitHubAppRun, selectGitHubAppRunRoute,
  selectConfiguredRunSource, assertConfiguredRunSourceUnchanged } from "./github-app-run-routing.ts";

const qaPrincipal = { companyId: "fixture-company", agentId: "fixture-qa" };
const devPrincipal = { companyId: "fixture-company", agentId: "fixture-dev" };
const otherPrincipal = { companyId: "fixture-company", agentId: "fixture-other" };

const manifest = {
  version: 1,
  repositories: {
    "Example/notetaker": { apps: { "agenzia-qa": {
      app_id: 101, installation_id: 201,
      permissions: { actions: "read", checks: "read" }, agents: [{ company_id: qaPrincipal.companyId, agent_id: qaPrincipal.agentId }],
    } } },
    "Example/paperclip": { apps: { "agenzia-dev": {
      app_id: 102, installation_id: 202,
      permissions: { contents: "write" }, agents: [{ company_id: devPrincipal.companyId, agent_id: devPrincipal.agentId }],
    } } },
  },
};

const run = (repoUrl, extra = []) => ({
  paperclipWorkspace: { repoUrl },
  paperclipWorkspaces: extra.map((url) => ({ repoUrl: url })),
});

const issue = { projectId: "project-fixture", projectWorkspaceId: "workspace-fixture",
  executionWorkspaceId: null, workspaceBindingRevision: 1, workspaceSelection: null };
const source = { id: "workspace-fixture", projectId: "project-fixture",
  sourceType: "git_repo", cwd: null, remoteProvider: null, remoteWorkspaceRef: null,
  setupCommand: null, cleanupCommand: null, metadata: null,
  repoUrl: "https://github.com/Example/notetaker.git", repoRef: null };
const snapshot = (overrides = {}) => ({ issue, workspaces: [source], inventory: [], ...overrides });

test("DB preflight selects one immutable configured source and exact app", () => {
  const selected = selectConfiguredRunSource(snapshot(), manifest, qaPrincipal);
  assert.deepEqual(selected, { projectId: "project-fixture", workspaceId: "workspace-fixture",
    executionWorkspaceId: null, bindingRevision: 1, requestedWorkspaceId: "workspace-fixture",
    sourceIssueId: null,
    selectionFingerprint: "null", inventory: [],
    repoUrl: source.repoUrl, repoRef: null,
    route: { companyId: qaPrincipal.companyId, agentId: qaPrincipal.agentId, repository: "Example/notetaker", app: "agenzia-qa", appId: 101,
      installationId: 201, permissions: { actions: "read", checks: "read" } } });
  assert.doesNotThrow(() => assertConfiguredRunSourceUnchanged(selected, snapshot()));
  assert.ok(Object.isFrozen(selected) && Object.isFrozen(selected.route) &&
    Object.isFrozen(selected.route.permissions));
});

test("DB preflight rejects missing, multiple and changed sources before materialization", () => {
  for (const rows of [[], [source, { ...source, id: "other" }], [{ ...source, repoUrl: null }]]) {
    assert.throws(() => selectConfiguredRunSource(snapshot({ workspaces: rows }), manifest, qaPrincipal));
  }
  const selected = selectConfiguredRunSource(snapshot(), manifest, qaPrincipal);
  for (const rows of [[], [source, { ...source, id: "other" }],
    [{ ...source, repoUrl: "https://github.com/Example/paperclip" }],
    [{ ...source, repoRef: "changed" }]]) {
    assert.throws(() => assertConfiguredRunSourceUnchanged(selected, snapshot({ workspaces: rows })));
  }
  assert.throws(() => assertConfiguredRunSourceUnchanged(selected,
    snapshot({ issue: { ...issue, workspaceSelection: { selection: { kind: "task_directory" } } } })));
  assert.throws(() => selectConfiguredRunSource(snapshot({ issue: { ...issue, workspaceSelection:
    { selection: { kind: "task_directory" } } } }), manifest, qaPrincipal));
  assert.throws(() => assertConfiguredRunSourceUnchanged(selected,
    snapshot({ issue: { ...issue, workspaceBindingRevision: 2 } })));
  assert.throws(() => selectConfiguredRunSource(snapshot({ referencedProjectIds: ["other-project"] }), manifest, qaPrincipal));
  assert.throws(() => selectConfiguredRunSource(snapshot({ inventory: [{ repoUrl: source.repoUrl }] }), manifest, qaPrincipal));
});

test("active reused binding selects its verified origin, never the current primary", () => {
  const old = { ...source, id: "bound-old" };
  const bound = { id: "bound-execution", companyId: "fixture-company", projectId: issue.projectId,
    projectWorkspaceId: old.id, sourceIssueId: "source-task", originIssueVerified: true,
    status: "active", repoUrl: old.repoUrl, baseRef: old.repoRef };
  const reused = snapshot({ issue: { ...issue, projectWorkspaceId: "current-primary",
    executionWorkspaceId: bound.id, workspaceSelection: null }, workspaces: [old,
      { id: "current-primary", projectId: issue.projectId, sourceType: "local_path",
        cwd: null, repoUrl: null, repoRef: null, remoteProvider: null, remoteWorkspaceRef: null,
        setupCommand: null, cleanupCommand: null }],
    executionWorkspace: bound });
  const selected = selectConfiguredRunSource(reused, manifest, qaPrincipal);
  assert.equal(selected.workspaceId, "bound-old");
  assert.equal(selected.executionWorkspaceId, "bound-execution");
  assert.equal(selected.sourceIssueId, "source-task");
  assert.doesNotThrow(() => assertConfiguredRunSourceUnchanged(selected, reused));
  assert.throws(() => selectConfiguredRunSource({ ...reused, workspaces: [old,
    { id: "current-primary", projectId: issue.projectId,
      repoUrl: "https://github.com/Example/paperclip", repoRef: null }] }, manifest, qaPrincipal));
  assert.throws(() => selectConfiguredRunSource({ ...reused,
    issue: { ...reused.issue, workspaceSelection: { selection: { kind: "existing", workspaceId: "another" } } } },
  manifest, qaPrincipal));
  assert.throws(() => assertConfiguredRunSourceUnchanged(selected, { ...reused,
    inventory: [{ repoUrl: "https://github.com/Example/paperclip" }] }));
  assert.throws(() => assertConfiguredRunSourceUnchanged(selected, { ...reused,
    executionWorkspace: { ...bound, repoUrl: "https://github.com/Example/paperclip" } }));
  assert.throws(() => assertConfiguredRunSourceUnchanged(selected, { ...reused,
    executionWorkspace: { ...bound, sourceIssueId: "another-source" } }));
  assert.throws(() => selectConfiguredRunSource({ ...reused,
    executionWorkspace: { ...bound, originIssueVerified: false } }, manifest, qaPrincipal));
  assert.throws(() => selectConfiguredRunSource({ ...reused,
    executionWorkspace: { ...bound, projectWorkspaceId: null } }, manifest, qaPrincipal));
});

test("one repository selects the exact app, installation and permissions", () => {
  assert.deepEqual(selectGitHubAppRunRoute(manifest, run("https://github.com/Example/notetaker.git"), qaPrincipal),
    { companyId: qaPrincipal.companyId, agentId: qaPrincipal.agentId, repository: "Example/notetaker", app: "agenzia-qa", appId: 101,
      installationId: 201, permissions: { actions: "read", checks: "read" } });
});

test("missing, multiple, unmapped and malformed repositories fail closed", () => {
  for (const [snapshot, message] of [
    [run(null), /exactly one/],
    [run("https://github.com/Example/notetaker", ["git@github.com:Example/paperclip.git"]), /exactly one/],
    [run("https://github.com/Example/unknown"), /not mapped/],
    [run("https://github.com/Example/notetaker?token=fake"), /exact GitHub repository/],
    [{ paperclipWorkspace: null }, /missing/],
  ]) assert.throws(() => selectGitHubAppRunRoute(manifest, snapshot, qaPrincipal), message);
});

test("agent must have a unique app route", () => {
  assert.throws(() => selectGitHubAppRunRoute(manifest, run("https://github.com/Example/notetaker"), devPrincipal), /unique route/);
  const duplicated = structuredClone(manifest);
  duplicated.repositories["Example/notetaker"].apps["agenzia-dev"] = {
    app_id: 103, installation_id: 203, permissions: { contents: "read" }, agents: [{ company_id: qaPrincipal.companyId, agent_id: qaPrincipal.agentId }],
  };
  assert.throws(() => selectGitHubAppRunRoute(duplicated, run("https://github.com/Example/notetaker"), qaPrincipal), /unique route/);
});

test("two concurrent selections are independent of global env", async () => {
  const original = process.env.GH_CONFIG_DIR;
  const [qa, dev] = await Promise.all([
    Promise.resolve().then(() => selectGitHubAppRunRoute(manifest, run("git@github.com:Example/notetaker.git"), qaPrincipal)),
    Promise.resolve().then(() => selectGitHubAppRunRoute(manifest, run("https://github.com/Example/paperclip"), devPrincipal)),
  ]);
  assert.deepEqual([qa.app, dev.app], ["agenzia-qa", "agenzia-dev"]);
  assert.equal(process.env.GH_CONFIG_DIR, original);
  assert.throws(() => repositoryForGitHubAppRun(run("https://github.com/Example/notetaker",
    ["https://github.com/Example/notetaker"])), /exactly one/);
});


test("same-name agents and companies cannot inherit a route", () => {
  const sameNameOtherId = { ...qaPrincipal, agentId: otherPrincipal.agentId };
  const sameNameOtherCompany = { ...qaPrincipal, companyId: "other-company" };
  assert.throws(() => selectGitHubAppRunRoute(manifest, run("https://github.com/Example/notetaker"), sameNameOtherId), /unique route/);
  assert.throws(() => selectGitHubAppRunRoute(manifest, run("https://github.com/Example/notetaker"), sameNameOtherCompany), /unique route/);
  const legacyName = structuredClone(manifest);
  legacyName.repositories["Example/notetaker"].apps["agenzia-qa"].agents = ["QA Fixture"];
  assert.throws(() => selectGitHubAppRunRoute(legacyName, run("https://github.com/Example/notetaker"), qaPrincipal), /invalid/);
});

test("write permissions outside Contents require another D11 decision", () => {
  for (const permission of ["pull_requests", "workflows", "actions"]) {
    const changed = structuredClone(manifest);
    changed.repositories["Example/notetaker"].apps["agenzia-qa"].permissions[permission] = "write";
    assert.throws(() => selectGitHubAppRunRoute(changed,
      run("https://github.com/Example/notetaker"), qaPrincipal), /invalid/);
  }
});

test("local, remote and command sources fail before Git acquisition", () => {
  for (const changed of [
    { sourceType: "local_path" }, { cwd: "/workspace/host-checkout" },
    { remoteProvider: "fixture" }, { setupCommand: "fixture-command" },
    { metadata: { githubRepositoryUrl: "https://github.com/Example/other" } },
  ]) assert.throws(() => selectConfiguredRunSource(snapshot({ workspaces: [{ ...source, ...changed }] }),
    manifest, qaPrincipal), /source is missing or changed/);
  const second = { ...source, id: "second", repoUrl: null, sourceType: "local_path", cwd: "/another" };
  assert.throws(() => selectConfiguredRunSource(snapshot({ workspaces: [source, second] }),
    manifest, qaPrincipal), /exactly one repository/);
  const catalogReference = { ...source, id: "catalog-reference", repoUrl: null,
    sourceType: "local_path", metadata: { githubRepositoryUrl: "https://github.com/Example/other" } };
  assert.throws(() => selectConfiguredRunSource(snapshot({ workspaces: [source, catalogReference] }),
    manifest, qaPrincipal), /exactly one repository/);
});
