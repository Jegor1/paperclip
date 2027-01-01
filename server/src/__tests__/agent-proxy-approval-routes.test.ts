import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentProxyApprovalRoutes } from "../routes/agent-proxy-approvals.js";
import { errorHandler } from "../middleware/index.js";

const service = vi.hoisted(() => ({ create: vi.fn(), describe: vi.fn(), approve: vi.fn(), revoke: vi.fn() }));
vi.mock("../services/agent-proxy-approvals.js", () => ({ agentProxyApprovalService: () => service }));

const id = "00000000-0000-4000-8000-000000000001";
function appFor(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor as typeof req.actor; next(); });
  app.use("/api", agentProxyApprovalRoutes({} as never));
  app.use(errorHandler);
  return app;
}

describe("agent proxy approval routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    service.describe.mockResolvedValue({ id, status: "pending", canApprove: true, configurationUnchanged: true });
    service.approve.mockResolvedValue({ id, status: "approved", canApprove: false });
  });

  it("rejects anonymous and agent-key approval without invoking the mutation", async () => {
    await request(appFor({ type: "none" })).get(`/api/agent-proxy-approvals/${id}`).expect(401);
    await request(appFor({ type: "board", source: "session", userId: "user" })).get("/api/agent-proxy-approvals/invalid").expect(400);
    await request(appFor({ type: "none" })).post(`/api/agent-proxy-approvals/${id}/approve`).send({}).expect(401);
    await request(appFor({ type: "agent", agentId: id, companyId: id, runId: id })).post(`/api/agent-proxy-approvals/${id}/approve`).send({}).expect(401);
    expect(service.approve).not.toHaveBeenCalled();
  });

  it("rejects a persistent agent key even when it names the current run", async () => {
    const body = { companyId: id, issueId: id, agentId: id };
    await request(appFor({ type: "agent", source: "agent_key", agentId: id, companyId: id, runId: id }))
      .post("/api/agent-proxy-approvals").send(body).expect(403);
    expect(service.create).not.toHaveBeenCalled();
    service.create.mockResolvedValue({ id, status: "pending" });
    await request(appFor({ type: "agent", source: "agent_jwt", agentId: id, companyId: id, runId: id }))
      .post("/api/agent-proxy-approvals").send(body).expect(201);
    expect(service.create).toHaveBeenCalledWith({ ...body, createdByAgentId: id, runId: id });
  });

  it("requires a browser session and passes only its user identity", async () => {
    await request(appFor({ type: "board", source: "board_api_key", userId: "user" })).post(`/api/agent-proxy-approvals/${id}/approve`).send({}).expect(401);
    await request(appFor({ type: "board", source: "session", userId: "user" })).get(`/api/agent-proxy-approvals/${id}`).expect(200);
    await request(appFor({ type: "board", source: "session", userId: "user" })).post(`/api/agent-proxy-approvals/${id}/approve`).send({}).expect(200);
    expect(service.approve).toHaveBeenCalledTimes(1);
    expect(service.approve).toHaveBeenCalledWith(id, "user");
  });
});
