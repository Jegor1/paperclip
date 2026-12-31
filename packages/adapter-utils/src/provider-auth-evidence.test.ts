import { describe, expect, it } from "vitest";
import { classifyError } from "./acpx-engine/execute.js";
import { isProviderAuthRejectionText } from "./provider-auth-evidence.js";

// The 28/12 09:05 failure: a database error before Claude was ever called.
const DB_ERROR = `Failed query: select "id" from "issue_thread_interactions" where "payload"->>'kind' = $1 -- 'connectionAuthorization' OAuth author credential login`;

describe("provider authentication evidence", () => {
  it.each(["prepare_turn", "turn", undefined] as const)("does not read a database error as a sign-in failure (phase %s)", (phase) => {
    expect(classifyError(new Error(DB_ERROR), phase).errorCode).not.toMatch(/auth/);
  });

  it.each([DB_ERROR, "author of connectionAuthorization", "OAuth callback stored", "credential_snapshot_invalid", "login_sessions row locked", "duration 401 ms"])("ignores %s", (text) => {
    expect(isProviderAuthRejectionText(text)).toBe(false);
  });

  it.each([
    "Authentication required", "Not logged in · Please run /login", "Failed to authenticate. API Error: 401 OAuth access token has expired",
    "unexpected status 401 Unauthorized", "Invalid API key", "login required", "authentication_error: invalid x-api-key",
  ])("accepts the provider signal %s", (text) => {
    expect(isProviderAuthRejectionText(text)).toBe(true);
    expect(classifyError(new Error(text), "turn").errorCode).toBe("acpx_auth_required");
  });

  it("accepts an HTTP 401 status and never blames the provider before it was contacted", () => {
    expect(classifyError(Object.assign(new Error("request failed"), { status: 401 }), "ensure_session").errorCode).toBe("acpx_auth_required");
    expect(classifyError(new Error("Authentication required"), "prepare_turn").errorCode).not.toMatch(/auth/);
    expect(classifyError(new Error("Authentication required"), "create_runtime").errorCode).not.toMatch(/auth/);
  });
});
