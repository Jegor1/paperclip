import type { ProviderQuotaResult } from "@paperclipai/shared";

const invalidCredentials = new Set([
  "credentials_unavailable",
  "authentication_required",
  "refresh_token_reused",
  "refresh_token_expired",
  "refresh_token_invalidated",
]);

/** Keep last successful windows through transient failures, never revoked auth. */
export function retainQuotaWindows(
  previous: ProviderQuotaResult[] | undefined,
  incoming: ProviderQuotaResult[],
): ProviderQuotaResult[] {
  return incoming.map((result) => {
    if (result.ok || (result.errorFamily && invalidCredentials.has(result.errorFamily))) return result;
    const last = previous?.find((entry) => entry.provider === result.provider && entry.accountKey === result.accountKey);
    return last?.windows.length
      ? { ...result, windows: last.windows, source: last.source, capturedAt: last.capturedAt }
      : result;
  });
}

// Never render adapter diagnostics, even when talking to an older server.
export function quotaUnavailableMessage(hasPreviousWindows: boolean): string {
  return hasPreviousWindows
    ? "Showing the last available quota. Updates will resume automatically."
    : "Subscription quota is currently unavailable. Check usage with your provider.";
}

const QUOTA_ERROR_MESSAGES: Record<string, (provider: string) => string> = {
  credentials_unavailable: () => "Subscription account not connected or its sign-in was revoked. Connect or reconnect it in AI connections.",
  authentication_required: () => "The provider rejected the saved sign-in. Sign in again in AI connections.",
  permission_denied: (provider) => provider === "anthropic"
    ? "The Claude token cannot read usage: the usage API requires the user:profile scope, which setup tokens do not have. Reconnect with a full Claude sign-in."
    : "The provider denied access to the usage API for this account.",
  provider_unavailable: () => "The provider usage API did not respond in time or returned an error. It will retry automatically.",
};

/** AGE-10963: name the error family on the Costs page instead of one generic text. */
export function quotaErrorMessage(errorFamily: string | null | undefined, provider: string, hasPreviousWindows: boolean): string {
  if (hasPreviousWindows && (!errorFamily || !invalidCredentials.has(errorFamily))) return quotaUnavailableMessage(true);
  const message = errorFamily ? QUOTA_ERROR_MESSAGES[errorFamily] : undefined;
  return message ? `${message(provider)} (${errorFamily})` : quotaUnavailableMessage(hasPreviousWindows);
}
