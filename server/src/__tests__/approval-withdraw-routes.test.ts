import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";

const mockApprovalService = vi.hoisted(() => ({
  getById: vi.fn(),
  withdraw: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("../services/authorization.js", async (importActual) => ({
    ...await importActual<typeof import("../services/authorization.js")>(),
    canActorReadApproval: async () => true,
  }));
  vi.doMock("../services/index.js", () => ({
    accessService: () => ({ decide: vi.fn() }),
    approvalService: () => mockApprovalService,
    heartbeatService: () => ({ wakeup: vi.fn() }),
    issueApprovalService: () => ({ listIssuesForApproval: vi.fn(), linkManyForApproval: vi.fn() }),
    logActivity: mockLogActivity,
    secretService: () => ({ normalizeHireApprovalPayloadForPersistence: vi.fn() }),
  }));
}

const routeModules = hoistModuleGraph(registerModuleMocks, async () => {
  const { errorHandler } = await import("../middleware/index.js");
  const { approvalRoutes } = await import("../routes/approvals.js");
  return { errorHandler, approvalRoutes };
});

const routeDb = {
  select: vi.fn(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        then: async (resolve: (rows: unknown[]) => unknown) => resolve([]),
      })),
    })),
  })),
} as any;

function createApp(actor: Record<string, unknown>) {
  const { errorHandler, approvalRoutes } = routeModules.value;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", approvalRoutes(routeDb));
  app.use(errorHandler);
  return app;
}

function agentActor(agentId: string) {
  return { type: "agent", agentId, companyId: "company-1", runId: "run-1", source: "api_key", isInstanceAdmin: false };
}

const reason = "Superata: il run context dello Sbloccatore è stato corretto in AGE-6362.";

function pendingApproval(overrides: Record<string, unknown> = {}) {
  return {
    id: "approval-1",
    companyId: "company-1",
    type: "request_board_approval",
    status: "pending",
    payload: {},
    requestedByAgentId: "agent-requester",
    decidedByUserId: null,
    ...overrides,
  };
}

describe("approval withdraw route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApprovalService.getById.mockReset();
    mockApprovalService.withdraw.mockReset();
    mockLogActivity.mockReset();
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("closes a pending request_board_approval with the reason and audits it to the requesting agent", async () => {
    mockApprovalService.getById.mockResolvedValue(pendingApproval());
    mockApprovalService.withdraw.mockResolvedValue(
      pendingApproval({ status: "cancelled", decisionNote: reason }),
    );

    const res = await request(createApp(agentActor("agent-requester")))
      .post("/api/approvals/approval-1/withdraw")
      .send({ reason });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("cancelled");
    expect(res.body.decidedByUserId).toBeNull();
    // The audit is written by svc.withdraw in the same transaction as the
    // status change (see approval-withdraw-persistence.test.ts).
    expect(mockApprovalService.withdraw).toHaveBeenCalledWith("approval-1", "agent-requester", reason, "run-1");
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("lets the requester withdraw a pending verification_change so it can be requested again", async () => {
    mockApprovalService.getById.mockResolvedValue(pendingApproval({ type: "verification_change" }));
    mockApprovalService.withdraw.mockResolvedValue(
      pendingApproval({ type: "verification_change", status: "cancelled", decisionNote: reason }),
    );

    const res = await request(createApp(agentActor("agent-requester")))
      .post("/api/approvals/approval-1/withdraw")
      .send({ reason });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("cancelled");
    expect(mockApprovalService.withdraw).toHaveBeenCalledWith("approval-1", "agent-requester", reason, "run-1");
  });

  it("rejects a withdraw from a different agent and leaves the approval untouched", async () => {
    mockApprovalService.getById.mockResolvedValue(pendingApproval());

    const res = await request(createApp(agentActor("agent-other")))
      .post("/api/approvals/approval-1/withdraw")
      .send({ reason });

    expect(res.status).toBe(403);
    expect(mockApprovalService.withdraw).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("rejects a withdraw from the board: it is not a decision", async () => {
    mockApprovalService.getById.mockResolvedValue(pendingApproval());

    const res = await request(createApp({
      type: "board", userId: "user-1", companyIds: ["company-1"], source: "session", isInstanceAdmin: false,
    }))
      .post("/api/approvals/approval-1/withdraw")
      .send({ reason });

    expect(res.status).toBe(403);
    expect(mockApprovalService.withdraw).not.toHaveBeenCalled();
  });

  it("requires a reason of at least 30 characters", async () => {
    mockApprovalService.getById.mockResolvedValue(pendingApproval());

    const res = await request(createApp(agentActor("agent-requester")))
      .post("/api/approvals/approval-1/withdraw")
      .send({ reason: "   superata                    " });

    expect(res.status).toBe(400);
    expect(mockApprovalService.withdraw).not.toHaveBeenCalled();
  });

  it("only withdraws request_board_approval or verification_change", async () => {
    mockApprovalService.getById.mockResolvedValue(pendingApproval({ type: "hire_agent" }));

    const res = await request(createApp(agentActor("agent-requester")))
      .post("/api/approvals/approval-1/withdraw")
      .send({ reason });

    expect(res.status).toBe(422);
    expect(mockApprovalService.withdraw).not.toHaveBeenCalled();
  });

  it("refuses to withdraw an approval that the board already decided", async () => {
    mockApprovalService.getById.mockResolvedValue(pendingApproval({ status: "approved", decidedByUserId: "user-1" }));

    const res = await request(createApp(agentActor("agent-requester")))
      .post("/api/approvals/approval-1/withdraw")
      .send({ reason });

    expect(res.status).toBe(409);
    expect(mockApprovalService.withdraw).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("is idempotent: a repeated withdraw returns the closed approval without a second audit entry", async () => {
    const closed = pendingApproval({ status: "cancelled", decisionNote: reason });
    mockApprovalService.getById.mockResolvedValue(closed);

    const res = await request(createApp(agentActor("agent-requester")))
      .post("/api/approvals/approval-1/withdraw")
      .send({ reason });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("cancelled");
    expect(mockApprovalService.withdraw).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("does not audit when a concurrent change made the conditional update a no-op", async () => {
    mockApprovalService.getById
      .mockResolvedValueOnce(pendingApproval())
      .mockResolvedValueOnce(pendingApproval({ status: "rejected", decidedByUserId: "user-1" }));
    mockApprovalService.withdraw.mockResolvedValue(null);

    const res = await request(createApp(agentActor("agent-requester")))
      .post("/api/approvals/approval-1/withdraw")
      .send({ reason });

    expect(res.status).toBe(409);
    expect(mockLogActivity).not.toHaveBeenCalled();
  });
});
