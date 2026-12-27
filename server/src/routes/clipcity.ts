import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { MAX_TILE_SIZE, TILE_SIZE, clipcityService, type ClipcityServiceOptions } from "../services/clipcity.js";
import { factoryBudgetSnapshot, factoryBudgetSnapshots } from "../services/clipcity-factory-budget.js";
import { clipcityEconomyService } from "../services/clipcity-economy.js";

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
