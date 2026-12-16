import { afterEach, describe, expect, it, vi } from "vitest";
import { armLostInteractionRecoveryAfterCreate, nextLostInteractionDeadline, startLostInteractionRecovery, stopLostInteractionRecovery } from "./lost-interaction-deadline.js";
import { LOST_INTERACTION_WAKE_GRACE_MS, LOST_INTERACTION_WAKE_RETRY_INTERVAL_MS } from "./lost-interaction-wakes.js";

describe("lost interaction deadline (sleep-aware)", () => {
  afterEach(() => { stopLostInteractionRecovery(); vi.useRealTimers(); });

  it("senza interazioni pendenti non c'è nessuna scadenza", async () => {
    vi.useFakeTimers();
    startLostInteractionRecovery({ run: async () => ({ unresolved: 0 }), restoreDeadline: async () => null });
    await vi.advanceTimersByTimeAsync(0);
    expect(nextLostInteractionDeadline()).toBeNull();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  });
  it("il produttore arma la scadenza, il giro gira una volta e non si riarma se tutto è risolto", async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => ({ unresolved: 0 }));
    startLostInteractionRecovery({ run, restoreDeadline: async () => null });
    armLostInteractionRecoveryAfterCreate();
    expect(nextLostInteractionDeadline()).toBe(Date.now() + LOST_INTERACTION_WAKE_GRACE_MS);
    await vi.advanceTimersByTimeAsync(LOST_INTERACTION_WAKE_GRACE_MS + 1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(nextLostInteractionDeadline()).toBeNull();
  });
  it("se resta qualcosa da risolvere si riarma al retry; all'avvio ripristina dal database", async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => ({ unresolved: 1 }));
    startLostInteractionRecovery({ run, restoreDeadline: async (after?: number) => (after === undefined ? Date.now() + 1000 : null) });
    await vi.advanceTimersByTimeAsync(1001);
    expect(run).toHaveBeenCalledTimes(1);
    expect(Math.abs((nextLostInteractionDeadline() ?? 0) - (Date.now() + LOST_INTERACTION_WAKE_RETRY_INTERVAL_MS))).toBeLessThanOrEqual(5);
  });
  it("due interazioni sfalsate: dopo la scadenza della prima si riarma sulla seconda", async () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    const deadlines = [t0 + 1000, t0 + 6000];
    const run = vi.fn(async () => ({ unresolved: 0 }));
    startLostInteractionRecovery({
      run,
      restoreDeadline: async (after?: number) => deadlines.find((d) => after === undefined || d > after) ?? null,
    });
    await vi.advanceTimersByTimeAsync(1001);
    expect(run).toHaveBeenCalledTimes(1);
    expect(nextLostInteractionDeadline()).toBe(t0 + 6000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(nextLostInteractionDeadline()).toBeNull();
  });
});
