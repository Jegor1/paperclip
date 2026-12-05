import { describe, expect, it } from "vitest";
import { instanceGeneralSettingsSchema, patchInstanceGeneralSettingsSchema } from "./instance.js";

describe("maxGlobalRunningRuns (AGE-6398)", () => {
  it("defaults to 12", () => {
    expect(instanceGeneralSettingsSchema.parse({}).maxGlobalRunningRuns).toBe(12);
  });

  it("accepts integers from 1 to 64 only", () => {
    for (const value of [1, 12, 64]) {
      expect(patchInstanceGeneralSettingsSchema.safeParse({ maxGlobalRunningRuns: value }).success).toBe(true);
    }
    for (const value of [0, 65, 2.5, -1, "12"]) {
      expect(patchInstanceGeneralSettingsSchema.safeParse({ maxGlobalRunningRuns: value }).success).toBe(false);
    }
  });
});
