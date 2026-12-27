import { describe, expect, it } from "vitest";
import { effectiveMaxConcurrentRuns, prioritizeQueuedRuns, QUEUE_AGING_MS } from "./queue-fairness.js";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const run = (id: string, issueId: string | null, ageMin: number) => ({ id, createdAt: new Date(NOW - ageMin * 60_000), contextSnapshot: issueId ? { issueId } : {} });

describe("prioritizeQueuedRuns aging", () => {
  const issueById = new Map([
    ["old-low", { status: "todo", priority: "low" }],
    ["new-crit", { status: "in_progress", priority: "critical" }],
    ["blocked-old", { status: "todo", priority: "low" }],
  ]);

  it("puts a run queued longer than 15 minutes before newer higher-priority runs", () => {
    const ordered = prioritizeQueuedRuns({
      queuedRuns: [run("new", "new-crit", 1), run("old", "old-low", 20)],
      dependencyReadiness: new Map(), issueById, now: NOW,
    });
    expect(ordered.map((r) => r.id)).toEqual(["old", "new"]);
  });

  it("keeps the normal order while nothing is aged", () => {
    const ordered = prioritizeQueuedRuns({
      queuedRuns: [run("old", "old-low", 10), run("new", "new-crit", 1)],
      dependencyReadiness: new Map(), issueById, now: NOW,
    });
    expect(ordered.map((r) => r.id)).toEqual(["new", "old"]);
  });

  it("serves aged runs oldest first and never ages a dependency-blocked run", () => {
    const ordered = prioritizeQueuedRuns({
      queuedRuns: [run("a", "old-low", 30), run("blocked", "blocked-old", 600), run("b", "old-low", 90)],
      dependencyReadiness: new Map([["blocked-old", { isDependencyReady: false }]]), issueById, now: NOW,
    });
    expect(ordered.map((r) => r.id)).toEqual(["b", "a", "blocked"]);
    expect(QUEUE_AGING_MS).toBe(15 * 60_000);
  });
});

describe("effectiveMaxConcurrentRuns", () => {
  it("raises a backlogged agent to 3 while the instance is under half of its cap", () => {
    expect(effectiveMaxConcurrentRuns({ policyMax: 1, queuedCount: 98, globalRunning: 10, globalLimit: 50 })).toBe(3);
  });
  it("keeps the policy with a shallow queue or a busy instance", () => {
    expect(effectiveMaxConcurrentRuns({ policyMax: 1, queuedCount: 10, globalRunning: 10, globalLimit: 50 })).toBe(1);
    expect(effectiveMaxConcurrentRuns({ policyMax: 1, queuedCount: 98, globalRunning: 25, globalLimit: 50 })).toBe(1);
  });
  it("never lowers a higher configured cap", () => {
    expect(effectiveMaxConcurrentRuns({ policyMax: 5, queuedCount: 98, globalRunning: 1, globalLimit: 50 })).toBe(5);
  });
});
