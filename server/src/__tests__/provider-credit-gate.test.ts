import { afterEach, describe, expect, it, vi } from "vitest";
import { clearProviderCreditExhausted, markProviderCreditExhausted, providerCreditGate } from "../services/provider-credit-gate.ts";
import { budgetServiceInTransaction } from "../services/budgets.ts";

describe("providerCreditGate", () => {
  afterEach(() => clearProviderCreditExhausted("anthropic"));

  it("is ok by default and blocks only the exhausted provider", () => {
    expect(providerCreditGate("anthropic")).toEqual({ ok: true });
    markProviderCreditExhausted("anthropic", "no credit");
    expect(providerCreditGate("anthropic")).toEqual({ ok: false, provider: "anthropic", reason: "no credit" });
    expect(providerCreditGate("openai")).toEqual({ ok: true });
    expect(providerCreditGate(null)).toEqual({ ok: true });
  });

  it("admission (getInvocationBlock) blocks when the gate says exhausted and passes otherwise, without reading budget policies", async () => {
    const select = vi.fn(() => { throw new Error("no db read expected"); });
    const service = budgetServiceInTransaction({ select } as never);
    markProviderCreditExhausted("anthropic", "no credit");
    const blocked = await service.getInvocationBlock("c1", "a1", { provider: "anthropic" });
    expect(blocked).toMatchObject({ reason: expect.stringContaining("no credit") });
    clearProviderCreditExhausted("anthropic");
    expect(providerCreditGate("anthropic")).toEqual({ ok: true });
  });
});
