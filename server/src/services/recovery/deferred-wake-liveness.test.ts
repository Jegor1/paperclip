import { describe, expect, it } from "vitest";
import {
  DEFERRED_WAKE_FRESH_MS,
  isDeferredWakeLiveExecutionPath,
} from "./deferred-wake-liveness.js";

const now = new Date("2026-12-05T10:00:00.000Z");
const companyId = "company-1";
const issueId = "issue-1";
const assigneeAgentId = "agent-1";
const issue = { id: issueId, companyId, assigneeAgentId };
const old = new Date(now.getTime() - DEFERRED_WAKE_FRESH_MS - 60_000);
const fresh = new Date(now.getTime() - 60_000);

function wake(overrides: Partial<{ companyId: string; issueId: string | null; agentId: string | null; createdAt: Date | string | null }> = {}) {
  return { companyId, issueId, agentId: assigneeAgentId, createdAt: old, ...overrides };
}

describe("isDeferredWakeLiveExecutionPath", () => {
  it("treats a deferred wake older than 10 minutes without a holder run as not live", () => {
    expect(isDeferredWakeLiveExecutionPath({ wake: wake(), issue, holderRuns: [], now })).toBe(false);
  });

  it("treats a deferred wake younger than 10 minutes as live", () => {
    expect(isDeferredWakeLiveExecutionPath({ wake: wake({ createdAt: fresh }), issue, holderRuns: [], now })).toBe(true);
    expect(isDeferredWakeLiveExecutionPath({ wake: wake({ createdAt: fresh.toISOString() }), issue, holderRuns: [], now })).toBe(true);
  });

  it("treats a deferred wake with unknown age and no holder as not live", () => {
    expect(isDeferredWakeLiveExecutionPath({ wake: wake({ createdAt: null }), issue, holderRuns: [], now })).toBe(false);
  });

  it.each(["queued", "running", "scheduled_retry"])("keeps an old deferred wake live while a %s holder runs on the same issue", (status) => {
    expect(isDeferredWakeLiveExecutionPath({
      wake: wake(), issue, now,
      holderRuns: [{ companyId, issueId, agentId: assigneeAgentId, status }],
    })).toBe(true);
  });

  it.each(["succeeded", "failed", "cancelled", "timed_out"])("ignores a %s run as holder", (status) => {
    expect(isDeferredWakeLiveExecutionPath({
      wake: wake(), issue, now,
      holderRuns: [{ companyId, issueId, agentId: assigneeAgentId, status }],
    })).toBe(false);
  });

  it("ignores holder runs of another issue or company", () => {
    expect(isDeferredWakeLiveExecutionPath({
      wake: wake(), issue, now,
      holderRuns: [
        { companyId, issueId: "issue-2", agentId: assigneeAgentId, status: "running" },
        { companyId: "company-2", issueId, agentId: assigneeAgentId, status: "running" },
      ],
    })).toBe(false);
  });

  it("ignores a wake of another issue or company even when fresh", () => {
    expect(isDeferredWakeLiveExecutionPath({ wake: wake({ createdAt: fresh, issueId: "issue-2" }), issue, holderRuns: [], now })).toBe(false);
    expect(isDeferredWakeLiveExecutionPath({ wake: wake({ createdAt: fresh, companyId: "company-2" }), issue, holderRuns: [], now })).toBe(false);
  });

  it("does not treat an ex-assignee deferred wake as live, even fresh or with a holder", () => {
    const exAssigneeWake = wake({ agentId: "agent-old", createdAt: fresh });
    expect(isDeferredWakeLiveExecutionPath({
      wake: exAssigneeWake, issue, now,
      holderRuns: [{ companyId, issueId, agentId: "agent-old", status: "running" }],
    })).toBe(false);
  });

  it("accepts a running holder of another agent but not a queued or scheduled one", () => {
    expect(isDeferredWakeLiveExecutionPath({
      wake: wake(), issue, now,
      holderRuns: [{ companyId, issueId, agentId: "agent-old", status: "running" }],
    })).toBe(true);
    expect(isDeferredWakeLiveExecutionPath({
      wake: wake(), issue, now,
      holderRuns: [
        { companyId, issueId, agentId: "agent-old", status: "queued" },
        { companyId, issueId, agentId: "agent-old", status: "scheduled_retry" },
      ],
    })).toBe(false);
  });

  it("skips agent checks when the issue has no agent assignee", () => {
    const userIssue = { id: issueId, companyId, assigneeAgentId: null };
    expect(isDeferredWakeLiveExecutionPath({
      wake: wake({ agentId: "agent-old" }), issue: userIssue, now,
      holderRuns: [{ companyId, issueId, agentId: "agent-2", status: "queued" }],
    })).toBe(true);
    expect(isDeferredWakeLiveExecutionPath({ wake: wake({ agentId: "agent-old" }), issue: userIssue, holderRuns: [], now })).toBe(false);
  });
});
