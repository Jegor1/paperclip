// AGE-11875: assigned work must keep moving. Recovery never parks an issue that
// belongs to an agent in `blocked`: it keeps the status, keeps the visible
// recovery action/comment, and queues another continuation with growing delay.

export const STRANDED_NEVER_STOP_RETRY_REASON = "stranded_never_stop";
export const NEVER_STOP_BASE_DELAY_MS = 2 * 60 * 1000;
export const NEVER_STOP_MAX_DELAY_MS = 30 * 60 * 1000;
export const NEVER_STOP_MANAGER_WAKE_AFTER_ATTEMPTS = 3;

/** attempt is 1-based: 2 min, 4, 8, 16, then capped at 30 min, forever. */
export function neverStopBackoffMs(attempt: number): number {
  const n = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const exponent = Math.min(n - 1, 16);
  return Math.min(NEVER_STOP_MAX_DELAY_MS, NEVER_STOP_BASE_DELAY_MS * 2 ** exponent);
}

export function shouldWakeManagerForNeverStop(attempt: number): boolean {
  // At the threshold, then only at doubling attempts (3, 6, 12, 24…): a stuck
  // issue keeps its manager informed without a run on every retry.
  if (attempt < NEVER_STOP_MANAGER_WAKE_AFTER_ATTEMPTS) return false;
  let mark = NEVER_STOP_MANAGER_WAKE_AFTER_ATTEMPTS;
  while (mark < attempt) mark *= 2;
  return mark === attempt;
}

export const NEVER_STOP_CONTINUATION_INSTRUCTION =
  "Automatic recovery could not confirm progress on this issue. Check the current state of the issue and of any external system before repeating external actions, then continue the work or hand it off.";

export const NEVER_STOP_MANAGER_INSTRUCTION =
  "This issue has been stuck through several automatic recovery attempts. Look at it and either help the assignee continue or reassign it to an agent that can.";
