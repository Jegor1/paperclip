import { describe, expect, it } from "vitest";
import { neverStopBackoffMs, shouldWakeManagerForNeverStop } from "./never-stop.js";

describe("never-stop recovery backoff (AGE-11875)", () => {
  it("starts at 2 minutes, doubles and caps at 30 minutes forever", () => {
    expect([1, 2, 3, 4, 5, 6, 50, 10_000].map((n) => neverStopBackoffMs(n) / 60_000))
      .toEqual([2, 4, 8, 16, 30, 30, 30, 30]);
  });
  it("treats invalid attempts as the first", () => {
    expect(neverStopBackoffMs(0)).toBe(120_000);
    expect(neverStopBackoffMs(Number.NaN)).toBe(120_000);
  });
  it("wakes the manager from the 3rd attempt on", () => {
    expect([1, 2, 3, 4].map(shouldWakeManagerForNeverStop)).toEqual([false, false, true, true]);
  });
});
