type RunProofInput = { status: string; resultJson: unknown; usageJson: unknown } | null | undefined;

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
    || record(run.usageJson)?.accountingProviderWorkStarted === false;
}
