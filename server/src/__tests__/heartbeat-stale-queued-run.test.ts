import { describe, expect, it } from "vitest";
import { isStaleQueuedRunWithIdleAgent, STALE_QUEUED_RUN_MS } from "../services/heartbeat/queue.ts";

const now = Date.parse("2026-12-23T12:00:00Z");
const old = new Date(now - STALE_QUEUED_RUN_MS - 60_000);
const fresh = new Date(now - 60_000);

describe("isStaleQueuedRunWithIdleAgent (AGE-10675)", () => {
  it("old queued run + idle agent => phantom, new wake must start its own run", () => {
    const q = { status: "queued", createdAt: old };
    expect(isStaleQueuedRunWithIdleAgent(q, [q], now)).toBe(true);
  });
  it("fresh queued run is still coalescable", () => {
    const q = { status: "queued", createdAt: fresh };
    expect(isStaleQueuedRunWithIdleAgent(q, [q], now)).toBe(false);
  });
  it("old queued run but agent busy is not phantom", () => {
    const q = { status: "queued", createdAt: old };
    expect(isStaleQueuedRunWithIdleAgent(q, [q, { status: "running" }], now)).toBe(false);
  });
  it("running runs are never phantom", () => {
    expect(isStaleQueuedRunWithIdleAgent({ status: "running", createdAt: old }, [], now)).toBe(false);
  });
});
