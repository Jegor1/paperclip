import { describe, expect, it } from "vitest";
import {
  VERIFICATION_APPROVER_MAX_WAKES,
  VERIFICATION_APPROVER_REWAKE_COOLDOWN_MS,
  decideVerificationApproverRewake,
} from "./verification-approver-wake.js";

const REQUESTED_AT = new Date("2026-12-04T09:57:27.000Z");
const minutes = (n: number) => new Date(REQUESTED_AT.getTime() + n * 60_000);

describe("decideVerificationApproverRewake (AGE-7228)", () => {
  it("wakes the approver again when the original wake was lost and nothing is live", () => {
    expect(decideVerificationApproverRewake({
      now: minutes(60), requestedAt: REQUESTED_AT, wakes: 1, lastWakeAt: minutes(19), hasLivePath: false,
    })).toEqual({ kind: "wake", attempt: 2 });
  });

  it("never wakes while the approver already has a queued wake or a live run on the task", () => {
    expect(decideVerificationApproverRewake({
      now: minutes(60), requestedAt: REQUESTED_AT, wakes: 1, lastWakeAt: minutes(19), hasLivePath: true,
    })).toEqual({ kind: "skip", reason: "live_path" });
  });

  it("waits the cooldown after the request and after the last wake", () => {
    expect(decideVerificationApproverRewake({
      now: minutes(5), requestedAt: REQUESTED_AT, wakes: 0, lastWakeAt: null, hasLivePath: false,
    })).toEqual({ kind: "skip", reason: "cooldown" });
    expect(decideVerificationApproverRewake({
      now: minutes(30), requestedAt: REQUESTED_AT, wakes: 1, lastWakeAt: minutes(25), hasLivePath: false,
    })).toEqual({ kind: "skip", reason: "cooldown" });
    expect(VERIFICATION_APPROVER_REWAKE_COOLDOWN_MS).toBe(15 * 60_000);
  });

  it("stops after the bounded number of wakes, the original one included", () => {
    expect(decideVerificationApproverRewake({
      now: minutes(600), requestedAt: REQUESTED_AT, wakes: VERIFICATION_APPROVER_MAX_WAKES,
      lastWakeAt: minutes(100), hasLivePath: false,
    })).toEqual({ kind: "skip", reason: "exhausted" });
    expect(VERIFICATION_APPROVER_MAX_WAKES).toBe(3);
  });
});
