import { describe, expect, it } from "vitest";
import { settleAgentStatus } from "./agent-status.js";

describe("settleAgentStatus", () => {
  it("failed outcome with a live scheduled_retry or queued successor settles to idle", () => {
    expect(settleAgentStatus({ runningCount: 0, outcome: "failed", hasLiveSuccessor: true })).toBe("idle");
    expect(settleAgentStatus({ runningCount: 0, outcome: "timed_out", hasLiveSuccessor: true })).toBe("idle");
  });
  it("failed outcome without successor stays error", () => {
    expect(settleAgentStatus({ runningCount: 0, outcome: "failed", hasLiveSuccessor: false })).toBe("error");
  });
  it("running wins, success and keepIdleOnFailure give idle", () => {
    expect(settleAgentStatus({ runningCount: 1, outcome: "failed", hasLiveSuccessor: false })).toBe("running");
    expect(settleAgentStatus({ runningCount: 0, outcome: "succeeded", hasLiveSuccessor: false })).toBe("idle");
    expect(settleAgentStatus({ runningCount: 0, outcome: "failed", keepIdleOnFailure: true, hasLiveSuccessor: false })).toBe("idle");
  });
});
