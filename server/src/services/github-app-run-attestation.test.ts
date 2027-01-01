import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { createGitHubAppRunAttestor } from "./github-app-run-attestation.js";

const mocked = vi.hoisted(() => ({
  capture: vi.fn(),
  assertSource: vi.fn(),
}));
vi.mock("./run-identity.js", () => ({ captureRunIdentity: mocked.capture }));
vi.mock("./heartbeat/github-app-run-sources.js", () => ({ assertRunSourcesUnchanged: mocked.assertSource }));

const route = Object.freeze({ companyId: "company", agentId: "agent",
  repository: "Example/notetaker", app: "agenzia-qa",
  appId: 101, installationId: 201,
  permissions: Object.freeze({ contents: "read" as const }) });
const selected = Object.freeze({ projectId: "project", workspaceId: "workspace",
  executionWorkspaceId: null, sourceIssueId: null, bindingRevision: 1, requestedWorkspaceId: "workspace",
  selectionFingerprint: "null", inventory: Object.freeze([]),
  repoUrl: "https://github.com/Example/notetaker.git", repoRef: null, route });
const db = {} as Db;
const binding = { companyId: "company", agentId: "agent", runId: "run", issueId: "issue", selected };

describe("GitHub App controller attestation", () => {
  beforeEach(() => {
    mocked.capture.mockReset();
    mocked.assertSource.mockReset();
    mocked.capture.mockResolvedValue({ run: { issueId: "issue", nativeIssueId: null, contextSnapshot: null } });
    mocked.assertSource.mockResolvedValue(undefined);
  });

  it("returns only the frozen route after active run identity and DB source checks", async () => {
    const callerBinding = { ...binding };
    const attest = createGitHubAppRunAttestor(db, callerBinding);
    callerBinding.runId = "other-run";
    callerBinding.issueId = "other-issue";
    await expect(attest()).resolves.toBe(route);
    expect(mocked.capture).toHaveBeenCalledWith(db, {
      companyId: "company", agentId: "agent", runId: "run",
    }, { readScope: "github_credentials" });
    expect(mocked.assertSource).toHaveBeenCalledWith(db, {
      companyId: "company", issueId: "issue", selected,
    });
  });

  it("denies a changed task identity before source acquisition", async () => {
    mocked.capture.mockResolvedValue({ run: { issueId: "other", nativeIssueId: null, contextSnapshot: null } });
    await expect(createGitHubAppRunAttestor(db, binding)()).rejects.toThrow("task identity changed");
    expect(mocked.assertSource).not.toHaveBeenCalled();
  });

  it("denies an inactive run or a changed repository binding", async () => {
    mocked.capture.mockRejectedValueOnce(new Error("run inactive"));
    await expect(createGitHubAppRunAttestor(db, binding)()).rejects.toThrow("run inactive");
    expect(mocked.assertSource).not.toHaveBeenCalled();
    mocked.assertSource.mockRejectedValueOnce(new Error("source drift"));
    await expect(createGitHubAppRunAttestor(db, binding)()).rejects.toThrow("source drift");
  });

  it("refuses an unfrozen route before opening a broker channel", () => {
    expect(() => createGitHubAppRunAttestor(db, { ...binding,
      selected: { ...selected, route: { ...route, permissions: { contents: "read" as const } } },
    })).toThrow("must be frozen");
  });

  it("refuses a route for another company or agent before opening a broker channel", () => {
    expect(() => createGitHubAppRunAttestor(db, { ...binding, agentId: "other-agent" }))
      .toThrow("route identity differs");
    expect(() => createGitHubAppRunAttestor(db, { ...binding, companyId: "other-company" }))
      .toThrow("route identity differs");
    expect(mocked.capture).not.toHaveBeenCalled();
  });
});
