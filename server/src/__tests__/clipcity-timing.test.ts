import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  POLL_INTERVAL_S,
  POLL_TIMEOUT_S,
  RECOVERY_INTERVAL_S,
  RECOVERY_TIMEOUT_S,
  RENDER_ALLOWANCE_S,
  STALE_AFTER_S,
  worstCaseDelayS,
} from "../services/clipcity-timing.js";
import { createStateReconciler, createStateRunner } from "../services/clipcity-state.js";

describe("live state timing budget (T038, FR-030)", () => {
  it("pins the documented constants", () => {
    expect([RECOVERY_INTERVAL_S, RECOVERY_TIMEOUT_S, POLL_INTERVAL_S, POLL_TIMEOUT_S]).toEqual([120, 60, 30, 15]);
    expect(RENDER_ALLOWANCE_S).toBe(5);
    expect(STALE_AFTER_S).toBe(300);
  });

  it("sums to at most 300 s including the 5 s redraw allowance", () => {
    const total = RECOVERY_INTERVAL_S + RECOVERY_TIMEOUT_S + POLL_INTERVAL_S + POLL_TIMEOUT_S + 5;
    expect(total).toBe(230);
    expect(total).toBeLessThanOrEqual(300);
    expect(worstCaseDelayS()).toBe(total);
  });
});

describe("recovery rounds with a fake clock (T038)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const sleep = (s: number) => new Promise<void>((resolve) => setTimeout(resolve, s * 1000));

  it("a lost event at the worst point is visible to the UI within 230 s", async () => {
    // "DB" truth and what the server has committed (state_version holder).
    let truth = 0;
    let committed = 0;
    const startedAt = Date.now();
    const roundDuration = RECOVERY_TIMEOUT_S - 1; // the slowest round that still commits
    const runner = createStateRunner({
      timeoutS: RECOVERY_TIMEOUT_S,
      recompute: async (_company, signal) => {
        const read = truth; // the round reads the DB at its start
        await sleep(roundDuration);
        if (signal.aborted) return;
        committed = read;
      },
    });
    const reconciler = createStateReconciler({ runner, listCompanyIds: async () => ["c1"], intervalS: RECOVERY_INTERVAL_S });
    reconciler.start();
    // first round starts at t=0 and has already read the DB; the change (event lost) lands just after.
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL_S * 1000 - 1); // not yet: first round at interval
    // align: the round that starts at t=120 reads truth=0; change happens right after it read.
    await vi.advanceTimersByTimeAsync(1);
    const changeAt = Date.now() - startedAt;
    truth = 1;

    // UI poller: worst phase = polled just before the commit, so the next poll is a full interval later.
    let seenAt: number | null = null;
    const commitAtMost = changeAt + RECOVERY_INTERVAL_S * 1000 + roundDuration * 1000;
    let pollerTime = commitAtMost - 1; // poll fires 1 ms before the commit: sees the old state
    const poll = async () => {
      await vi.advanceTimersByTimeAsync(Math.max(0, pollerTime - (Date.now() - startedAt)));
      if (committed === 1) seenAt = Date.now() - startedAt + POLL_TIMEOUT_S * 1000;
      else {
        pollerTime += POLL_INTERVAL_S * 1000;
        await poll();
      }
    };
    await poll();
    reconciler.stop();
    const delayS = (seenAt! - changeAt) / 1000 + RENDER_ALLOWANCE_S;
    expect(delayS).toBeLessThanOrEqual(230);
    expect(delayS).toBeLessThanOrEqual(300);
  });

  it("a round that runs past the timeout is interrupted and produces no state_version", async () => {
    let versions = 0;
    const errors: unknown[] = [];
    const runner = createStateRunner({
      timeoutS: RECOVERY_TIMEOUT_S,
      onError: (e) => errors.push(e),
      recompute: async (_company, signal) => {
        await sleep(RECOVERY_TIMEOUT_S + 30);
        if (signal.aborted) return; // nothing is committed once interrupted
        versions += 1;
      },
    });
    const result = runner.run("c1");
    await vi.advanceTimersByTimeAsync(RECOVERY_TIMEOUT_S * 1000);
    expect(await result).toEqual({ status: "timeout" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(versions).toBe(0);
    expect(errors).toHaveLength(1);
  });

  it("the next round restarts from scratch after a timeout", async () => {
    let calls = 0;
    let versions = 0;
    const runner = createStateRunner({
      timeoutS: RECOVERY_TIMEOUT_S,
      recompute: async (_company, signal) => {
        calls += 1;
        await sleep(calls === 1 ? RECOVERY_TIMEOUT_S + 30 : 1);
        if (signal.aborted) return;
        versions += 1;
      },
    });
    const first = runner.run("c1");
    await vi.advanceTimersByTimeAsync(RECOVERY_TIMEOUT_S * 1000);
    expect((await first).status).toBe("timeout");
    const second = runner.run("c1");
    await vi.advanceTimersByTimeAsync(1000);
    expect((await second).status).toBe("done");
    expect(versions).toBe(1);
  });

  it("never overlaps two rounds of the same company (per-company lock)", async () => {
    let running = 0;
    let maxRunning = 0;
    const runner = createStateRunner({
      timeoutS: RECOVERY_TIMEOUT_S,
      recompute: async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await sleep(10);
        running -= 1;
      },
    });
    const a = runner.run("c1");
    const b = runner.run("c1");
    const other = runner.run("c2");
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await a).status).toBe("done");
    expect((await b).status).toBe("skipped");
    expect((await other).status).toBe("done");
    expect(maxRunning).toBe(2); // c1 and c2 in parallel, never c1 twice
    // lock released: a later round runs
    const c = runner.run("c1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await c).status).toBe("done");
  });

  it("the reconciler fires every 120 s and a slow round is not overlapped by the next tick", async () => {
    let started = 0;
    let running = 0;
    let maxRunning = 0;
    const runner = createStateRunner({
      timeoutS: RECOVERY_TIMEOUT_S,
      recompute: async () => {
        started += 1;
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await sleep(RECOVERY_TIMEOUT_S - 1);
        running -= 1;
      },
    });
    const reconciler = createStateReconciler({ runner, listCompanyIds: async () => ["c1"], intervalS: RECOVERY_INTERVAL_S });
    reconciler.start();
    await vi.advanceTimersByTimeAsync(RECOVERY_INTERVAL_S * 3 * 1000);
    reconciler.stop();
    expect(started).toBe(3);
    expect(maxRunning).toBe(1);
  });
});
