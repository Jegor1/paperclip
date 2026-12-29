import { describe, expect, it } from "vitest";
import { didAutomaticRecoveryFail } from "./use-cases.js";

describe("didAutomaticRecoveryFail (AGE-11875)", () => {
  const ctx = { retryReason: "issue_continuation_needed" };
  it("counts a failed recovery run", () => {
    expect(didAutomaticRecoveryFail({ status: "failed", contextSnapshot: ctx, errorCode: "adapter_failed" }, "issue_continuation_needed")).toBe(true);
  });
  it("never counts a run cancelled only because the issue was reassigned", () => {
    expect(didAutomaticRecoveryFail({ status: "cancelled", contextSnapshot: ctx, errorCode: "issue_reassigned" }, "issue_continuation_needed")).toBe(false);
  });
});
