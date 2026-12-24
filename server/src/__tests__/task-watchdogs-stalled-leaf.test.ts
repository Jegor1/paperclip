import { describe, expect, it } from "vitest";
import { classifyTaskWatchdogSubtree, type TaskWatchdogClassifierIssue } from "../services/task-watchdogs.ts";

// AGE-7069: AGE-6889 (assigned todo leaf) sat idle for ~8h inside the AGE-6405
// watched subtree and the watchdog never fired (triggerCount 0) because any
// live path anywhere in the subtree classified the whole subtree as `live`.

const companyId = "company-1";
const sourceId = "source-1";
const stalledLeafId = "leaf-stalled";
const busyLeafId = "leaf-busy";
const evaluatedAt = new Date("2026-06-17T09:00:00.000Z");
const longAgo = new Date("2026-06-17T00:05:00.000Z");
const STALLED_AFTER_MS = 30 * 60 * 1000;

function issue(overrides: Partial<TaskWatchdogClassifierIssue> = {}): TaskWatchdogClassifierIssue {
  return {
    id: sourceId,
    companyId,
    identifier: "PAP-1",
    title: "Source",
    status: "in_progress",
    parentId: null,
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    originKind: "manual",
    updatedAt: longAgo,
    createdAt: longAgo,
    ...overrides,
  };
}

function classify(overrides: Partial<Parameters<typeof classifyTaskWatchdogSubtree>[0]> = {}) {
  return classifyTaskWatchdogSubtree({
    watchdog: { companyId, issueId: sourceId, lastReviewedFingerprint: null },
    issues: [
      issue(),
      issue({ id: stalledLeafId, identifier: "PAP-2", parentId: sourceId, status: "todo", assigneeAgentId: "agent-md" }),
      issue({ id: busyLeafId, identifier: "PAP-3", parentId: sourceId, status: "in_progress", assigneeAgentId: "agent-2", updatedAt: evaluatedAt }),
    ],
    evaluatedAt,
    stalledLeafAfterMs: STALLED_AFTER_MS,
    ...overrides,
  });
}

describe("task watchdog stalled leaf classification", () => {
  it("does not let a live sibling hide an assigned todo leaf with no run and no wake", () => {
    const result = classify({
      activeRuns: [{ companyId, issueId: busyLeafId, agentId: "agent-2", status: "running" }],
    });
    expect(result.state).toBe("stopped");
    if (result.state !== "stopped") return;
    expect(result.stoppedLeaves.map((leaf) => leaf.issueId)).toContain(stalledLeafId);
  });

  it("ignores an orphan deferred wake older than the stalled threshold on the leaf itself", () => {
    const result = classify({
      queuedWakeRequests: [{
        companyId,
        issueId: stalledLeafId,
        agentId: "agent-md",
        status: "deferred_issue_execution",
        createdAt: longAgo,
      }],
    });
    expect(result.state).toBe("stopped");
  });

  it("keeps a recent wake on the leaf live", () => {
    const result = classify({
      queuedWakeRequests: [{
        companyId,
        issueId: stalledLeafId,
        agentId: "agent-md",
        status: "queued",
        createdAt: new Date(evaluatedAt.getTime() - 60_000),
      }],
      activeRuns: [{ companyId, issueId: busyLeafId, agentId: "agent-2", status: "running" }],
    });
    expect(result.state).toBe("live");
  });

  it("does not flag a leaf with a real blocker as stalled", () => {
    const result = classify({
      activeRuns: [{ companyId, issueId: busyLeafId, agentId: "agent-2", status: "running" }],
      blockers: [{ companyId, blockerIssueId: busyLeafId, blockedIssueId: stalledLeafId }],
    });
    expect(result.state).toBe("live");
  });

  it("does not flag a leaf with its own live run as stalled", () => {
    const result = classify({
      activeRuns: [
        { companyId, issueId: busyLeafId, agentId: "agent-2", status: "running" },
        { companyId, issueId: stalledLeafId, agentId: "agent-md", status: "running" },
      ],
    });
    expect(result.state).toBe("live");
  });

  it("is inert when the stalled threshold is not configured", () => {
    const result = classify({
      stalledLeafAfterMs: undefined,
      activeRuns: [{ companyId, issueId: busyLeafId, agentId: "agent-2", status: "running" }],
    });
    expect(result.state).toBe("live");
  });
});
