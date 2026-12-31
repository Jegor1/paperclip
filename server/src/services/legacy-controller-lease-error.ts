// AGE-11875: a lost controller lease is an infrastructure event (the server that
// owned the run restarted or stalled), never a setup failure of the agent. It
// must classify as the transient `controller_lease_lost` whatever the dispatch
// state, so recovery retries it instead of parking the issue.

export const CONTROLLER_LEASE_LOST_ERROR_CODE = "controller_lease_lost";
export const CONTROLLER_LEASE_LOST_MESSAGE = "Legacy controller lease lost";

export class LegacyControllerLeaseLostError extends Error {
  readonly code = CONTROLLER_LEASE_LOST_ERROR_CODE;
  constructor(message = CONTROLLER_LEASE_LOST_MESSAGE) {
    super(message);
    this.name = "LegacyControllerLeaseLostError";
  }
}

export function isLegacyControllerLeaseLostError(err: unknown): boolean {
  if (err instanceof LegacyControllerLeaseLostError) return true;
  return err instanceof Error && err.message.includes(CONTROLLER_LEASE_LOST_MESSAGE);
}

/** The errorCode for a lost lease, or null when `err` is something else. */
export function controllerLeaseLostErrorCode(err: unknown): string | null {
  return isLegacyControllerLeaseLostError(err) ? CONTROLLER_LEASE_LOST_ERROR_CODE : null;
}
