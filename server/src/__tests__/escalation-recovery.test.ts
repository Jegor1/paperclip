import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ESCALATION_COMMENT_PREFIXES,
  classifyEscalation,
  escalationRetryDelayMs,
  escalationRetryLimit,
  readEscalationRecoveryConfig,
} from "../services/recovery/escalation-recovery.js";

const MIN = 60_000;
const NOT_INVOKABLE = "Paperclip cannot safely continue automatic recovery because the original assignee is not invokable. The source assignment is unchanged and the board must choose the next action.";
const DISPATCH = "Paperclip automatically retried dispatch for this assigned `todo` issue after a lost wake/run, but it still has no live execution path. Moving it to `blocked` so it is visible for intervention.";
const CONTINUATION = "Paperclip automatically retried continuation for this assigned `in_progress` issue and the retry made progress, but it still has no live execution path.";

const RETRIED_RUN = "Paperclip retried this issue's run after it ended without finishing, but the bounded retry budget is spent and it still has no live execution path. Moving it to `blocked` so it is visible for intervention.";

describe("classifyEscalation (AGE-6911)", () => {
  const base = { cause: "stranded_assigned_issue", ownerType: "board", evidence: {} };
  it("restarts a retried run only with proof that the provider never started", () => {
    expect(classifyEscalation({ ...base, lastSystemComment: RETRIED_RUN, providerNeverStarted: true })).toBe("retried_run");
    expect(classifyEscalation({ ...base, lastSystemComment: RETRIED_RUN, providerNeverStarted: false })).toBeNull();
    expect(classifyEscalation({ ...base, lastSystemComment: RETRIED_RUN })).toBeNull();
  });
  it("treats an action followed by a successful run as stale, whatever the last comment says", () => {
    expect(classifyEscalation({ ...base, lastSystemComment: "Some other comment", succeededAfter: true })).toBe("stale_after_success");
    expect(classifyEscalation({ ...base, lastSystemComment: null, succeededAfter: true })).toBe("stale_after_success");
    expect(classifyEscalation({ ...base, ownerType: "agent", lastSystemComment: null, succeededAfter: true })).toBeNull();
    expect(classifyEscalation({ ...base, cause: "configuration_incomplete", lastSystemComment: null, succeededAfter: true })).toBeNull();
  });
  it("waits nothing for the first stale restart, then 10/30 min; 10/30/120 min for a retried run", () => {
    expect([0, 1, 2].map((n) => escalationRetryDelayMs("stale_after_success", n))).toEqual([0, 10 * MIN, 30 * MIN]);
    expect(escalationRetryLimit("stale_after_success")).toBe(3);
    expect([0, 1, 2].map((n) => escalationRetryDelayMs("retried_run", n))).toEqual([10 * MIN, 30 * MIN, 120 * MIN]);
  });
});

describe("classifyEscalation", () => {
  it("recognizes the four kinds", () => {
    expect(classifyEscalation({ cause: "stranded_assigned_issue", ownerType: "board", evidence: {}, lastSystemComment: NOT_INVOKABLE })).toBe("assignee_not_invokable");
    expect(classifyEscalation({ cause: "stranded_assigned_issue", ownerType: "board", evidence: {}, lastSystemComment: DISPATCH })).toBe("retried_dispatch");
    expect(classifyEscalation({ cause: "stranded_assigned_issue", ownerType: "board", evidence: {}, lastSystemComment: CONTINUATION })).toBe("retried_continuation");
    expect(classifyEscalation({ cause: "deliberate_wait_without_target", ownerType: "board", evidence: { terminalReason: "owner_repair_failed" }, lastSystemComment: null })).toBe("disposition_exhausted");
  });
  it("leaves a disposition that waits on purpose alone", () => {
    expect(classifyEscalation({ cause: "deliberate_wait_without_target", ownerType: "board", evidence: { terminalReason: "unchanged_source_state_exhausted" }, lastSystemComment: null })).toBeNull();
  });
  it("returns null for anything else", () => {
    const base = { cause: "stranded_assigned_issue", ownerType: "board", evidence: {} };
    expect(classifyEscalation({ ...base, lastSystemComment: "The original recovery target is over budget" })).toBeNull();
    expect(classifyEscalation({ ...base, lastSystemComment: "The AI connection is available again. Paperclip is resuming this task" })).toBeNull();
    expect(classifyEscalation({ ...base, lastSystemComment: null })).toBeNull();
    expect(classifyEscalation({ ...base, ownerType: "agent", lastSystemComment: DISPATCH })).toBeNull();
    expect(classifyEscalation({ ...base, cause: "configuration_incomplete", lastSystemComment: NOT_INVOKABLE })).toBeNull();
    expect(classifyEscalation({ cause: "deliberate_wait_without_target", ownerType: "agent", evidence: { terminalReason: "x" }, lastSystemComment: null })).toBeNull();
    expect(classifyEscalation({ cause: "deliberate_wait_without_target", ownerType: "board", evidence: {}, lastSystemComment: null })).toBeNull();
  });
});

describe("escalationRetryDelayMs and escalationRetryLimit", () => {
  it("waits 5/30/120 min for a not invokable assignee", () => {
    expect([0, 1, 2].map((n) => escalationRetryDelayMs("assignee_not_invokable", n))).toEqual([5 * MIN, 30 * MIN, 120 * MIN]);
  });
  it("waits 10/30/120 min for dispatch and continuation, 30/120 min for disposition", () => {
    expect([0, 1, 2].map((n) => escalationRetryDelayMs("retried_dispatch", n))).toEqual([10 * MIN, 30 * MIN, 120 * MIN]);
    expect([0, 1, 2].map((n) => escalationRetryDelayMs("retried_continuation", n))).toEqual([10 * MIN, 30 * MIN, 120 * MIN]);
    expect([0, 1].map((n) => escalationRetryDelayMs("disposition_exhausted", n))).toEqual([30 * MIN, 120 * MIN]);
  });
  it("allows 3 restarts, 2 for disposition", () => {
    expect(escalationRetryLimit("assignee_not_invokable")).toBe(3);
    expect(escalationRetryLimit("retried_dispatch")).toBe(3);
    expect(escalationRetryLimit("retried_continuation")).toBe(3);
    expect(escalationRetryLimit("disposition_exhausted")).toBe(2);
  });
});

describe("readEscalationRecoveryConfig", () => {
  it("defaults to 2 restarts, 200 checks, 20 running runs, no dry run", () => {
    expect(readEscalationRecoveryConfig({})).toEqual({ limit: 2, checkLimit: 200, maxRunning: 20, dryRun: false });
  });
  it("reads the environment and ignores invalid values", () => {
    expect(readEscalationRecoveryConfig({ PAPERCLIP_ESCALATION_RECOVERY_MAX_PER_PASS: "3", PAPERCLIP_ESCALATION_RECOVERY_MAX_CHECKED: "50", PAPERCLIP_ESCALATION_RECOVERY_MAX_RUNNING: "5", PAPERCLIP_ESCALATION_RECOVERY_DRY_RUN: "1" }))
      .toEqual({ limit: 3, checkLimit: 50, maxRunning: 5, dryRun: true });
    expect(readEscalationRecoveryConfig({ PAPERCLIP_ESCALATION_RECOVERY_MAX_PER_PASS: "x", PAPERCLIP_ESCALATION_RECOVERY_DRY_RUN: "0" }))
      .toEqual({ limit: 2, checkLimit: 200, maxRunning: 20, dryRun: false });
  });
});

describe("comment prefixes", () => {
  it("still appear in the recovery service source", () => {
    const source = readFileSync(fileURLToPath(new URL("../services/recovery/service.ts", import.meta.url)), "utf8");
    for (const prefix of Object.values(ESCALATION_COMMENT_PREFIXES)) expect(source).toContain(prefix);
  });
});
