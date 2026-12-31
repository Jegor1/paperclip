import { describe, expect, it } from "vitest";
import { countTransitiveDependents, escalatedPriorityForImpact } from "./stalled-blocker-impact.js";

describe("stalled blocker impact (AGE-8473)", () => {
  it("counts transitive dependents once, cycle safe", () => {
    const edges = [
      { blockerId: "a", dependentId: "b" },
      { blockerId: "a", dependentId: "c" },
      { blockerId: "b", dependentId: "d" },
      { blockerId: "c", dependentId: "d" },
      { blockerId: "d", dependentId: "a" },
    ];
    expect(countTransitiveDependents(edges, "a")).toBe(3);
    expect(countTransitiveDependents(edges, "z")).toBe(0);
  });
  it("raises low/medium to high from 5 dependents only", () => {
    expect(escalatedPriorityForImpact("medium", 5)).toBe("high");
    expect(escalatedPriorityForImpact("low", 9)).toBe("high");
    expect(escalatedPriorityForImpact("medium", 4)).toBeNull();
    expect(escalatedPriorityForImpact("high", 20)).toBeNull();
    expect(escalatedPriorityForImpact("critical", 20)).toBeNull();
  });
});
