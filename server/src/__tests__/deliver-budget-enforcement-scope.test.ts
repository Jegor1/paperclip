import { beforeEach, describe, expect, it, vi } from "vitest";

const reconcilePolicyHolds = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../services/agent-lifecycle.js", () => ({
  createAgentLifecycle: () => ({ reconcilePolicyHolds }),
}));

import { deliverBudgetEnforcement } from "../services/budgets.ts";

describe("deliverBudgetEnforcement scope", () => {
  beforeEach(() => reconcilePolicyHolds.mockClear());

  it("without an agent id does not scan every agent of the company (the periodic policy sweep covers it)", async () => {
    await deliverBudgetEnforcement({} as never, {}, "company-1", undefined);
    expect(reconcilePolicyHolds).not.toHaveBeenCalled();
  });

  it("with an agent id reconciles only that agent", async () => {
    await deliverBudgetEnforcement({} as never, {}, "company-1", "agent-1");
    expect(reconcilePolicyHolds).toHaveBeenCalledTimes(1);
    expect(reconcilePolicyHolds).toHaveBeenCalledWith("company-1", "agent-1");
  });
});
