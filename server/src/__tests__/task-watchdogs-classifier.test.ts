import { describe, expect, it } from "vitest";
import { classifyTaskWatchdogSubtree, type TaskWatchdogClassifierIssue } from "../services/task-watchdogs.ts";

const companyId = "company-1";
const sourceId = "source-1";

function issue(overrides: Partial<TaskWatchdogClassifierIssue> = {}): TaskWatchdogClassifierIssue {
  return {
    id: sourceId,
    companyId,
    identifier: "PAP-1",
    title: "Source",
    status: "todo",
    parentId: null,
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    originKind: "manual",
    updatedAt: new Date("2026-06-17T20:00:00.000Z"),
    ...overrides,
  };
}

function classify(overrides: Partial<Parameters<typeof classifyTaskWatchdogSubtree>[0]> = {}) {
  return classifyTaskWatchdogSubtree({
    watchdog: {
      companyId,
      issueId: sourceId,
      lastReviewedFingerprint: null,
    },
    issues: [issue()],
    ...overrides,
  });
}

// Upstream pruned the broad classifier suite (#22831); only our AGE-7073 cases remain.
describe("task watchdog subtree classifier", () => {
  describe("deferred wakes (AGE-7073)", () => {
    const evaluatedAt = new Date("2026-12-05T10:00:00.000Z");
    const minutesAgo = (minutes: number) => new Date(evaluatedAt.getTime() - minutes * 60_000);
    const deferredWake = (overrides: Record<string, unknown> = {}) => ({
      companyId,
      issueId: sourceId,
      agentId: "agent-1",
      status: "deferred_issue_execution",
      createdAt: minutesAgo(11),
      ...overrides,
    });

    it("does not treat a deferred wake older than 10 minutes without a holder run as live", () => {
      const result = classify({ queuedWakeRequests: [deferredWake()], evaluatedAt });
      expect(result.state).toBe("stopped");
    });

    it("treats a deferred wake younger than 10 minutes as live", () => {
      const result = classify({ queuedWakeRequests: [deferredWake({ createdAt: minutesAgo(9) })], evaluatedAt });
      expect(result).toMatchObject({ state: "live", liveIssueIds: [sourceId] });
    });

    it.each(["queued", "running", "scheduled_retry"])("treats an old deferred wake with a %s holder as live", (status) => {
      const result = classify({
        queuedWakeRequests: [deferredWake()],
        activeRuns: [{ companyId, issueId: sourceId, agentId: "agent-1", status }],
        evaluatedAt,
      });
      expect(result).toMatchObject({ state: "live", liveIssueIds: [sourceId] });
    });

    it("does not treat a fresh deferred wake of an ex-assignee as live", () => {
      const result = classify({
        queuedWakeRequests: [deferredWake({ agentId: "agent-old", createdAt: minutesAgo(1) })],
        evaluatedAt,
      });
      expect(result.state).toBe("stopped");
    });
  });
});
