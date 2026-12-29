import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIndependentTicker, runStepsIsolated } from "../services/independent-ticker.ts";

describe("independent ticker", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps promoting every tick while another chain is held in flight forever", async () => {
    const chain = createIndependentTicker({ name: "chain", maxInFlightMs: 10_000_000, run: () => new Promise(() => undefined) });
    const promote = vi.fn(async () => undefined);
    const promoter = createIndependentTicker({ name: "promote", maxInFlightMs: 90_000, run: promote });
    for (let i = 0; i < 5; i++) {
      chain();
      await promoter();
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(promote).toHaveBeenCalledTimes(5);
  });

  it("skips while in flight and releases the gate after the max duration", async () => {
    const run = vi.fn(() => new Promise<void>(() => undefined));
    const onSkip = vi.fn();
    const tick = createIndependentTicker({ name: "t", maxInFlightMs: 90_000, run, onSkip });
    tick();
    await vi.advanceTimersByTimeAsync(30_000);
    tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(onSkip).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(61_000);
    tick();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("step 1 rejects, step 2 still runs", async () => {
    const second = vi.fn();
    const onError = vi.fn();
    await runStepsIsolated(
      [{ name: "a", run: async () => { throw new Error("boom"); } }, { name: "b", run: second }],
      { timeoutMs: 1000, onError },
    );
    expect(onError).toHaveBeenCalledWith("a", expect.any(Error));
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("step 1 hangs, times out and step 2 runs", async () => {
    const second = vi.fn();
    const onTimeout = vi.fn();
    const done = runStepsIsolated(
      [{ name: "a", run: () => new Promise(() => undefined) }, { name: "b", run: second }],
      { timeoutMs: 1000, onTimeout },
    );
    await vi.advanceTimersByTimeAsync(1001);
    await done;
    expect(onTimeout).toHaveBeenCalledWith("a");
    expect(second).toHaveBeenCalledTimes(1);
  });
});
