type RunProofInput = {
  status: string;
  resultJson: unknown;
  usageJson: unknown;
  startedAt?: Date | string | null;
  processPid?: number | null;
} | null | undefined;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const TERMINAL_RUN_STATUSES = ["failed", "timed_out", "interrupted", "cancelled", "succeeded"];

/**
 * Proof that a run never reached the provider: a terminal run with one of the two explicit flags the cost accounting already
 * trusts. A missing flag is not proof; the outcome is then uncertain and nothing may be replayed on the strength of it (AGE-6911).
 */
export function providerNeverStarted(run: RunProofInput): boolean {
  if (!run || !TERMINAL_RUN_STATUSES.includes(run.status)) return false;
  return record(record(run.resultJson)?.executionRecovery)?.providerWorkStarted === false
    || record(run.usageJson)?.accountingProviderWorkStarted === false
    || runNeverClaimed(run);
}

/**
 * AGE-10350: a cancelled or failed run that was never claimed (no start time) and never had a process never reached the
 * provider either. The claim writes startedAt before any adapter runs, so this needs the row's real fields, not a missing key.
 */
function runNeverClaimed(run: NonNullable<RunProofInput>): boolean {
  return (run.status === "cancelled" || run.status === "failed")
    && "startedAt" in run && run.startedAt == null
    && (run.processPid ?? null) === null;
}
