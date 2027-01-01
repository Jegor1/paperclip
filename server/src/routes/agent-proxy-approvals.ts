import { Router } from "express";
import { z } from "zod";
import { createAgentProxyApprovalSchema } from "@paperclipai/shared";
import type { Db } from "@paperclipai/db";
import { badRequest, forbidden, unauthorized } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { agentProxyApprovalService } from "../services/agent-proxy-approvals.js";
import { assertCompanyAccess } from "./authz.js";

const idSchema = z.string().uuid();
function approvalId(value: unknown) {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw badRequest("Invalid approval ID");
  return parsed.data;
}

export function agentProxyApprovalRoutes(db: Db, publicBaseUrl?: () => string | null | undefined) {
  const router = Router();
  const service = agentProxyApprovalService(db);
  router.use("/agent-proxy-approvals", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  router.post("/agent-proxy-approvals", validate(createAgentProxyApprovalSchema), async (req, res) => {
    if (req.actor.type !== "agent" || req.actor.source !== "agent_jwt" || !req.actor.agentId || !req.actor.runId) {
      throw forbidden("Active signed agent run required");
    }
    assertCompanyAccess(req, req.body.companyId);
    const result = await service.create({ ...req.body, createdByAgentId: req.actor.agentId, runId: req.actor.runId });
    const approvalPath = `/agent-proxy-approvals/${result.id}`;
    const origin = publicBaseUrl?.()?.replace(/\/+$/, "");
    res.status(201).json({ ...result, approvalPath, approvalUrl: origin ? `${origin}${approvalPath}` : null });
  });

  router.get("/agent-proxy-approvals/:id", async (req, res) => {
    const id = approvalId(req.params.id);
    if (req.actor.type === "board") {
      if (req.actor.source !== "session" || !req.actor.userId) throw unauthorized("Board session required");
      res.json(await service.describe(id, { userId: req.actor.userId }));
      return;
    }
    if (req.actor.type === "agent" && req.actor.agentId && req.actor.companyId) {
      res.json(await service.describe(id, { agentId: req.actor.agentId, companyId: req.actor.companyId }));
      return;
    }
    throw unauthorized("Board session required");
  });

  router.post("/agent-proxy-approvals/:id/approve", async (req, res) => {
    if (req.actor.type !== "board" || req.actor.source !== "session" || !req.actor.userId) throw unauthorized("Board session required");
    res.json(await service.approve(approvalId(req.params.id), req.actor.userId));
  });

  router.post("/agent-proxy-approvals/:id/revoke", async (req, res) => {
    const id = approvalId(req.params.id);
    if (req.actor.type === "board" && req.actor.source === "session" && req.actor.userId) {
      res.json(await service.revoke(id, { userId: req.actor.userId }));
      return;
    }
    if (req.actor.type === "agent" && req.actor.agentId && req.actor.companyId) {
      res.json(await service.revoke(id, { agentId: req.actor.agentId, companyId: req.actor.companyId, runId: req.actor.runId }));
      return;
    }
    throw unauthorized("Board session or creator agent required");
  });
  return router;
}
