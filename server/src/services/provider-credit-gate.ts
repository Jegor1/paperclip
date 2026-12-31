/**
 * Provider credit gate (AGE-11875). The only hard stop on spend: a provider is
 * either usable or marked "credit exhausted" by whoever checks its balance
 * (one call per provider, outside the run path). Admission only reads an
 * in-memory flag. Budget policies no longer hold or pause agents.
 */
export type ProviderCreditVerdict = { ok: true } | { ok: false; provider: string; reason: string };

const exhausted = new Map<string, string>();

/** Stub hook: returns "ok" unless a provider was marked exhausted. */
export function providerCreditGate(provider: string | null | undefined): ProviderCreditVerdict {
  if (!provider) return { ok: true };
  const reason = exhausted.get(provider);
  return reason === undefined ? { ok: true } : { ok: false, provider, reason };
}

export function markProviderCreditExhausted(provider: string, reason = "credit exhausted") {
  exhausted.set(provider, reason);
}

export function clearProviderCreditExhausted(provider: string) {
  exhausted.delete(provider);
}
