import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { clipcityDirectorService, type ClipcityDirectorOptions } from "../services/clipcity-director.js";
import { MAX_TILE_SIZE, TILE_SIZE, clipcityService, type ClipcityServiceOptions } from "../services/clipcity.js";

const BASE = "/companies/:companyId/clipcity";

function tileIndex(value: unknown, name: string, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value)) throw badRequest(`Invalid ${name}`);
  return Number(value);
}

/** City view (spec 001, contract v2): read-only board routes; one city per company. */
export function clipcityRoutes(db: Db, options: ClipcityServiceOptions & ClipcityDirectorOptions = {}) {
  const router = Router();
  const service = clipcityService(db, options);
  const director = clipcityDirectorService(db, options);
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
  return router;
}
