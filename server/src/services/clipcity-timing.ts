/**
 * Timing of the live building state (spec 001, FR-030, SC-004: at most 300 s of delay). One file, so that whoever
 * changes an interval breaks the budget test instead of the requirement.
 */
export const RECOVERY_INTERVAL_S = 120;
export const RECOVERY_TIMEOUT_S = 60;
export const POLL_INTERVAL_S = 30;
export const POLL_TIMEOUT_S = 15;
/** Applying the differences and redrawing (measured in T029). */
export const RENDER_ALLOWANCE_S = 5;
/** Beyond this age of the last successful computation the UI shows the "stale since" warning (FR-031). */
export const STALE_AFTER_S = 300;

/** Worst case: event lost right after a recovery round read the DB. */
export function worstCaseDelayS(): number {
  return RECOVERY_INTERVAL_S + RECOVERY_TIMEOUT_S + POLL_INTERVAL_S + POLL_TIMEOUT_S + RENDER_ALLOWANCE_S;
}
