import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { MAX_TILE_SIZE, TILE_SIZE, clipcityService, type ClipcityServiceOptions } from "../services/clipcity.js";
import { clipcityDetailsService } from "../services/clipcity-details.js";

const BASE = "/companies/:companyId/clipcity";

function tileIndex(value: unknown, name: string, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value)) throw badRequest(`Invalid ${name}`);
  return Number(value);
}

function uuid(value: unknown) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw badRequest("Invalid id");
  return value;
}

/** City view (spec 001, contract v2): read-only board routes; one city per company. */
export function clipcityRoutes(db: Db, options: ClipcityServiceOptions = {}) {
  const router = Router();
  const service = clipcityService(db, options);
  const details = clipcityDetailsService(db);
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
  router.get(`${BASE}/interiors/:objectId`, async (req, res) => {
    res.json(await details.getInterior(req.params.companyId as string, uuid(req.params.objectId)));
  });
  router.get(`${BASE}/projects/:projectId/tree`, async (req, res) => {
    res.json(await details.getTree(req.params.companyId as string, uuid(req.params.projectId)));
  });
  router.get(`${BASE}/tasks/:issueId/detail`, async (req, res) => {
    res.json(await details.getTaskDetail(req.params.companyId as string, uuid(req.params.issueId)));
  });
  return router;
}
