import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { clipcityDetailService, isUuid } from "../services/clipcity-detail.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { clipcityStateService, subscribeStateDiffs } from "../services/clipcity-state.js";
import { MAX_TILE_SIZE, TILE_SIZE, clipcityService, type ClipcityServiceOptions } from "../services/clipcity.js";

const BASE = "/companies/:companyId/clipcity";

function tileIndex(value: unknown, name: string, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value)) throw badRequest(`Invalid ${name}`);
  return Number(value);
}

/** City view (spec 001, contract v2): read-only board routes; one city per company. */
export function clipcityRoutes(db: Db, options: ClipcityServiceOptions = {}) {
  const router = Router();
  const service = clipcityService(db, options);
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
  return router;
}
