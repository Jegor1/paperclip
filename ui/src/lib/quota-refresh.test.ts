import { describe, expect, it } from "vitest";
import { quotaErrorMessage } from "./quota-refresh";

describe("quotaErrorMessage (AGE-10963)", () => {
  it("names each error family instead of the generic text", () => {
    expect(quotaErrorMessage("credentials_unavailable", "anthropic", false)).toMatch(/not connected|reconnect/i);
    expect(quotaErrorMessage("authentication_required", "anthropic", false)).toMatch(/sign in again/i);
    expect(quotaErrorMessage("permission_denied", "anthropic", false)).toMatch(/user:profile/);
    expect(quotaErrorMessage("provider_unavailable", "anthropic", false)).toMatch(/did not respond/i);
    for (const family of ["credentials_unavailable", "authentication_required", "permission_denied", "provider_unavailable"]) {
      expect(quotaErrorMessage(family, "anthropic", false)).not.toBe(quotaErrorMessage(undefined, "anthropic", false));
    }
  });
  it("prefixes the error family code so it is visible on the Costs page", () => {
    expect(quotaErrorMessage("permission_denied", "anthropic", false)).toContain("(permission_denied)");
  });
  it("keeps the retained-windows notice for transient failures", () => {
    expect(quotaErrorMessage("provider_unavailable", "openai", true)).toMatch(/last available quota/i);
    expect(quotaErrorMessage(undefined, "openai", false)).toMatch(/currently unavailable/i);
  });
});
