/**
 * Spacing between automatic attempts while a provider quota is exhausted.
 * Short retry delays burn the whole bounded budget inside the exhausted window,
 * so attempts follow the quota instead: 5 min, 15 min, then every hour.
 */
export const PROVIDER_QUOTA_BACKOFF_STEPS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

export function providerQuotaBackoffMs(consecutiveQuotaFailures: number): number {
  const index = Math.min(
    Math.max(Math.floor(consecutiveQuotaFailures) || 1, 1),
    PROVIDER_QUOTA_BACKOFF_STEPS_MS.length,
  ) - 1;
  return PROVIDER_QUOTA_BACKOFF_STEPS_MS[index]!;
}
