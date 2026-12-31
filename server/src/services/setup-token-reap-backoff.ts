/**
 * Per-lease retry schedule for the setup-token reaper. A lease whose release
 * keeps failing (provider down, sandbox gone) used to be retried by every
 * sweep, i.e. every 30 s forever. Each failure now doubles the wait for that
 * lease (30 s, 60 s, ... capped at 1 h); a success forgets it.
 */
export const SETUP_TOKEN_REAP_BACKOFF_BASE_MS = 30_000;
export const SETUP_TOKEN_REAP_BACKOFF_CAP_MS = 3_600_000;

export interface SetupTokenReapBackoff {
  shouldAttempt(leaseId: string, now: number): boolean;
  recordFailure(leaseId: string, now: number): void;
  recordSuccess(leaseId: string): void;
}

export function createSetupTokenReapBackoff(): SetupTokenReapBackoff {
  const state = new Map<string, { failures: number; nextAttemptAt: number }>();
  return {
    shouldAttempt(leaseId, now) {
      const entry = state.get(leaseId);
      return !entry || now >= entry.nextAttemptAt;
    },
    recordFailure(leaseId, now) {
      const failures = (state.get(leaseId)?.failures ?? 0) + 1;
      const wait = Math.min(
        SETUP_TOKEN_REAP_BACKOFF_CAP_MS,
        SETUP_TOKEN_REAP_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 16),
      );
      state.set(leaseId, { failures, nextAttemptAt: now + wait });
    },
    recordSuccess(leaseId) {
      state.delete(leaseId);
    },
  };
}
