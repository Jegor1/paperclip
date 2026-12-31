import { describe, expect, it, vi } from "vitest";

const factory = vi.hoisted(() => vi.fn(() => async () => ({ scanned: 0, accounted: 0 })));
vi.mock("../services/run-cost-accounting.js", async (orig) => ({
  ...(await orig<typeof import("../services/run-cost-accounting.js")>()),
  createCostAccountingReconciler: factory,
}));
vi.mock("../services/decision-models.js", async (orig) => ({
  ...(await orig<typeof import("../services/decision-models.js")>()),
  decisionModelService: () => ({ recoverInterrupted: async () => undefined }),
}));

import { heartbeatService } from "../services/heartbeat.ts";

describe("heartbeatService.reconcileCostAccounting", () => {
  it("builds the cost-accounting reconciler once so its single-flight guard works across ticks", async () => {
    const svc = heartbeatService({} as never);
    await svc.reconcileCostAccounting();
    await svc.reconcileCostAccounting();
    expect(factory).toHaveBeenCalledTimes(1);
  });
});
