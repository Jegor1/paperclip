/**
 * Small helpers that keep periodic recovery work from stalling behind itself.
 *
 * - runStepsIsolated: each step has its own try/catch and its own deadline, so a
 *   throwing or hanging step never prevents the following ones from running.
 * - createIndependentTicker: single-flight guard that releases by itself after
 *   `maxInFlightMs`, so one hung pass cannot suppress every later tick.
 */

export type TickerStep = { name: string; run: () => Promise<unknown> | unknown };

export type RunStepsOptions = {
  timeoutMs: number;
  onError?: (step: string, err: unknown) => void;
  onTimeout?: (step: string) => void;
};

export async function runStepsIsolated(steps: TickerStep[], options: RunStepsOptions): Promise<void> {
  for (const step of steps) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol("timeout");
    try {
      const work = Promise.resolve().then(() => step.run());
      // A step that loses the race keeps running; swallow its late rejection.
      work.catch(() => undefined);
      const deadline = new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), options.timeoutMs);
      });
      const outcome = await Promise.race([work, deadline]);
      if (outcome === timedOut) options.onTimeout?.(step.name);
    } catch (err) {
      options.onError?.(step.name, err);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export type IndependentTickerOptions = {
  name: string;
  run: () => Promise<unknown> | unknown;
  /** The in-flight gate is released after this long even if `run` never settles. */
  maxInFlightMs: number;
  onSkip?: (name: string) => void;
  onError?: (name: string, err: unknown) => void;
  onGateReleased?: (name: string) => void;
};

export function createIndependentTicker(options: IndependentTickerOptions) {
  let inFlightSince: number | null = null;
  let generation = 0;
  return function tick(): Promise<void> | undefined {
    const now = Date.now();
    if (inFlightSince !== null) {
      if (now - inFlightSince < options.maxInFlightMs) {
        options.onSkip?.(options.name);
        return undefined;
      }
      options.onGateReleased?.(options.name);
    }
    inFlightSince = now;
    const mine = ++generation;
    let started: Promise<unknown>;
    try { started = Promise.resolve(options.run()); } catch (err) { started = Promise.reject(err); }
    return started
      .then(() => undefined, (err) => options.onError?.(options.name, err))
      .finally(() => {
        if (generation === mine) inFlightSince = null;
      });
  };
}
