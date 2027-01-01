import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { costRoutes } from "../routes/costs.js";
import { errorHandler } from "../middleware/error-handler.js";

const mocks = vi.hoisted(() => ({ trend: vi.fn(), decide: vi.fn(), quota: vi.fn() }));
vi.mock("../services/index.js", () => ({
  heartbeatService: () => ({}), costService: () => ({ subscriptionTrend: mocks.trend }), financeService: () => ({}), budgetService: () => ({}),
  companyService: () => ({}), agentService: () => ({}), issueService: () => ({}), accessService: () => ({ decide: mocks.decide }),
}));
vi.mock("../services/quota-windows.js", () => ({ fetchCompanyQuotaWindows: mocks.quota }));
vi.mock("../services/accounting-integrity.js", () => ({ accountingIntegrityService: () => ({}) }));
vi.mock("../services/billing-reconciliation.js", () => ({ billingReconciliationService: () => ({}) }));

const companyId = "11111111-1111-4111-8111-111111111111";
const otherCompanyId = "33333333-3333-4333-8333-333333333333";
function app(type: "board" | "agent" = "board") {
  const instance = express(); instance.use(express.json());
  instance.use((req, _res, next) => {
    req.actor = type === "board"
      ? { type: "board", source: "session", userId: "alice", companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: "member" }] } as typeof req.actor
      : { type: "agent", agentId: "agent", companyId } as typeof req.actor;
    next();
  });
  instance.use("/api", costRoutes({} as Db)); instance.use(errorHandler); return instance;
}
const body = { from: "2026-11-29T00:00:00.000Z", to: "2026-12-05T15:00:00.000Z", days: [] };
beforeEach(() => { vi.clearAllMocks(); mocks.decide.mockResolvedValue({ allowed: true }); mocks.trend.mockResolvedValue(body); });

describe("AGE-7560 GET /costs/subscription-trend authorization", () => {
  it("returns the company trend to a board member with cost visibility", async () => {
    const res = await request(app()).get(`/api/companies/${companyId}/costs/subscription-trend`);
    expect(res.status).toBe(200); expect(res.body).toEqual(body);
    expect(mocks.trend).toHaveBeenCalledExactlyOnceWith(companyId);
    expect(mocks.quota).not.toHaveBeenCalled();
  });
  it("rejects an agent even for its own company", async () => {
    expect((await request(app("agent")).get(`/api/companies/${companyId}/costs/subscription-trend`)).status).toBe(403);
    expect(mocks.trend).not.toHaveBeenCalled();
  });
  it("rejects a board user asking another company's data", async () => {
    expect((await request(app()).get(`/api/companies/${otherCompanyId}/costs/subscription-trend`)).status).toBe(403);
    expect(mocks.trend).not.toHaveBeenCalled();
  });
  it("rejects when cost visibility is denied", async () => {
    mocks.decide.mockResolvedValue({ allowed: false });
    expect((await request(app()).get(`/api/companies/${companyId}/costs/subscription-trend`)).status).toBe(403);
    expect(mocks.trend).not.toHaveBeenCalled();
  });
});
