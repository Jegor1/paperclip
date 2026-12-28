import { beforeEach, describe, expect, it } from "vitest";
import {
  claimBlockerVerifierWake,
  commentLooksLikeBlockerClaim,
  resetBlockerClaimWakeThrottleForTests,
} from "./blocker-claim-wakeup.js";

const V = "bbb4ae45-26b6-48d2-ad9c-51cc096e0f45";
const base = { issueId: "i1", issueStatus: "in_progress", becameBlocked: false, verifierAgentId: V };

describe("blocker claim wakeup", () => {
  beforeEach(() => resetBlockerClaimWakeThrottleForTests());

  it.each(["Manca il file X", "MANCANO le chiavi", "non c'è l'accesso", "non c’è", "Credenziali assenti", "impossibile pushare", "key Missing", "Not Found"])(
    "riconosce «%s»", (t) => expect(commentLooksLikeBlockerClaim(t)).toBe(true));
  it("ignora testo neutro", () => expect(commentLooksLikeBlockerClaim("tutto ok, procedo")).toBe(false));

  it("sveglia lo Sbloccatore quando il task passa a blocked", () => {
    expect(claimBlockerVerifierWake({ ...base, issueStatus: "blocked", becameBlocked: true })).toEqual({ agentId: V, trigger: "blocked" });
  });
  it("sveglia su commento con «manca»", () => {
    expect(claimBlockerVerifierWake({ ...base, commentBody: "manca il file /x" })?.trigger).toBe("keyword");
  });
  it("non sveglia su commento neutro", () => {
    expect(claimBlockerVerifierWake({ ...base, commentBody: "ok" })).toBeNull();
  });
  it("non sveglia sui commenti dello Sbloccatore stesso", () => {
    expect(claimBlockerVerifierWake({ ...base, commentBody: "manca", actorAgentId: V })).toBeNull();
  });
  it("al massimo un risveglio per task ogni 10 minuti", () => {
    const t0 = 1_000_000;
    expect(claimBlockerVerifierWake({ ...base, commentBody: "manca", now: t0 })).not.toBeNull();
    expect(claimBlockerVerifierWake({ ...base, commentBody: "manca ancora", now: t0 + 9 * 60_000 })).toBeNull();
    expect(claimBlockerVerifierWake({ ...base, issueId: "i2", commentBody: "manca", now: t0 + 1000 })).not.toBeNull();
    expect(claimBlockerVerifierWake({ ...base, commentBody: "manca", now: t0 + 10 * 60_000 })).not.toBeNull();
  });
  it("non sveglia su task chiusi", () => {
    expect(claimBlockerVerifierWake({ ...base, issueStatus: "done", commentBody: "manca" })).toBeNull();
  });
});
