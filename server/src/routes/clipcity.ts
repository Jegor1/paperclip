import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { clipcityDetailService, isUuid } from "../services/clipcity-detail.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { clipcityDirectorService, type ClipcityDirectorOptions } from "../services/clipcity-director.js";
import { clipcityStateService, subscribeStateDiffs } from "../services/clipcity-state.js";
import { MAX_TILE_SIZE, TILE_SIZE, clipcityService, type ClipcityServiceOptions } from "../services/clipcity.js";
import { factoryBudgetSnapshot, factoryBudgetSnapshots } from "../services/clipcity-factory-budget.js";
import { clipcityEconomyService } from "../services/clipcity-economy.js";

const BASE = "/companies/:companyId/clipcity";

function tileIndex(value: unknown, name: string, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value)) throw badRequest(`Invalid ${name}`);
  return Number(value);
}

/** City view (spec 001, contract v2): board routes (PATCH /objects/:id moves a building); one city per company. */
export function clipcityRoutes(db: Db, options: ClipcityServiceOptions & ClipcityDirectorOptions = {}) {
  const router = Router();
  const service = clipcityService(db, options);
  const director = clipcityDirectorService(db, options);
  const stateService = clipcityStateService(db);
  router.use(BASE, (req, res, next) => {
    assertCompanyAccess(req, req.params.companyId as string);
    assertBoard(req);
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });
  router.get(`${BASE}/city`, async (req, res) => {
    res.json(await service.getOrCreateCity(req.params.companyId as string));
  });
  router.get(`${BASE}/tiles`, async (req, res) => {
    const col = tileIndex(req.query.col, "col");
    const row = tileIndex(req.query.row, "row");
    const size = tileIndex(req.query.size, "size", TILE_SIZE);
    if (size < 1 || size > MAX_TILE_SIZE) throw badRequest(`size must be between 1 and ${MAX_TILE_SIZE}`);
    res.json(await service.getTile(req.params.companyId as string, col, row, size));
  });
  router.get(`${BASE}/needs-you`, async (req, res) => {
    res.json({ items: await director.needsYou(req.params.companyId as string) });
  });
  router.post(`${BASE}/orders`, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const created = await director.createOrder(req.params.companyId as string, req.actor.userId ?? "board", {
      title: body.title as string,
      description: body.description as string | undefined,
      assigneeAgentId: body.assigneeAgentId as string,
      projectId: (body.projectId as string | undefined) ?? null,
    });
    res.status(201).json(created);
  });
  router.get(`${BASE}/notices`, async (req, res) => {
    res.json({ notices: await director.listNotices(req.params.companyId as string) });
  });
  router.get(`${BASE}/params`, async (req, res) => {
    res.json({ params: await director.listParams(req.params.companyId as string) });
  });
  router.put(`${BASE}/params/:key`, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json(await director.setParam(req.params.companyId as string, req.actor.userId ?? "board", req.params.key as string, body.value));
  });
  const detail = clipcityDetailService(db);
  const uuidParam = (value: unknown, name: string) => {
    if (typeof value !== "string" || !isUuid(value)) throw badRequest(`Invalid ${name}`);
    return value;
  };
  router.get(`${BASE}/interiors/:objectId`, async (req, res) => {
    res.json(await detail.interior(req.params.companyId as string, uuidParam(req.params.objectId, "objectId")));
  });
  router.get(`${BASE}/projects/:projectId/tree`, async (req, res) => {
    res.json(await detail.projectTree(req.params.companyId as string, uuidParam(req.params.projectId, "projectId")));
  });
  router.get(`${BASE}/tasks/:issueId/detail`, async (req, res) => {
    res.json(await detail.taskDetail(req.params.companyId as string, uuidParam(req.params.issueId, "issueId")));
  });
  router.get(`${BASE}/state`, async (req, res) => {
    const raw = req.query.since;
    if (raw !== undefined && (typeof raw !== "string" || !/^\d{1,15}$/.test(raw))) throw badRequest("Invalid since");
    const since = raw === undefined ? 0 : Number(raw);
    res.json(await stateService.statesSince(req.params.companyId as string, since));
  });
  router.get(`${BASE}/stream`, async (req, res) => {
    const companyId = req.params.companyId as string;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "private, no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (diff: unknown) => res.write(`event: state\ndata: ${JSON.stringify(diff)}\n\n`);
    const unsubscribe = subscribeStateDiffs(companyId, send);
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
    keepAlive.unref?.();
    req.on("close", () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
    try {
      const { stateVersion, states } = await stateService.statesSince(companyId, 0);
      send({ stateVersion, states });
    } catch {
      res.write(": snapshot-unavailable\n\n");
    }
  });
  router.patch(`${BASE}/objects/:id`, async (req, res) => {
    const id = req.params.id as string;
    const { anchorCol, anchorRow, layoutVersion } = (req.body ?? {}) as Record<string, unknown>;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw badRequest("Invalid object id");
    for (const [name, v] of Object.entries({ anchorCol, anchorRow, layoutVersion })) {
      if (typeof v !== "number" || !Number.isInteger(v) || v < (name === "layoutVersion" ? 1 : -1000) || v > 1_000_000) throw badRequest(`Invalid ${name}`);
    }
    res.json(await service.moveObject(req.params.companyId as string, id, anchorCol as number, anchorRow as number, layoutVersion as number));
  });
  router.get(`${BASE}/factories/:factoryId/budget`, async (req, res) => {
    const month = req.query.month;
    if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
      throw badRequest("Expected month YYYY-MM");
    res.json(await factoryBudgetSnapshot(db, req.params.companyId as string, req.params.factoryId as string, month));
  });
  router.get(`${BASE}/factories/budgets`, async (req, res) => {
    const month = req.query.month;
    if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
      throw badRequest("Expected month YYYY-MM");
    res.json(await factoryBudgetSnapshots(db, req.params.companyId as string, month));
  });
  router.get(`${BASE}/agents/:agentId/statement`, async (req, res) => {
    res.json(await clipcityEconomyService(db).statement(req.params.companyId as string, req.params.agentId as string));
  });
  return router;
}
