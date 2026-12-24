import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  clipcityCities,
  clipcityObjects,
  clipcityRoadSegments,
  companies,
  createDb,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { clipcityRoutes } from "../routes/clipcity.js";
import { errorHandler } from "../middleware/error-handler.js";
import { CIVIC_KINDS, validateLayout } from "../services/clipcity-generator/index.js";
import { layoutFromPayload } from "../services/clipcity.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const otherCompanyId = "22222222-2222-4222-8222-222222222222";

type Actor = Record<string, unknown>;
const board: Actor = { type: "board", userId: "alice", source: "session", companyIds: [companyId], memberships: [{ companyId, membershipRole: "owner", status: "active" }] };

describe("clipcity /city and /tiles (T027)", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;

  function app(actor: Actor = board) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = actor as never;
      next();
    });
    server.use("/api", clipcityRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const city = (actor?: Actor, company = companyId) => request(app(actor)).get(`/api/companies/${company}/clipcity/city`);

  async function addAgents(n: number, prefix: string, adapterType = "claude_local") {
    const rows = Array.from({ length: n }, (_, i) => ({ companyId, name: `${prefix}-${i}`, role: i % 2 ? "engineer" : "qa", adapterType }));
    return db.insert(agents).values(rows).returning({ id: agents.id });
  }

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-city-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "City", issuePrefix: "CCY" },
      { id: otherCompanyId, name: "Other", issuePrefix: "CCO" },
    ]);
  }, 90_000);
  beforeEach(async () => {
    await db.delete(clipcityCities);
    await db.delete(agents);
  });
  afterAll(async () => {
    await database?.cleanup();
  }, 30_000);

  it("generates and saves the city from the DB on the first call", async () => {
    await addAgents(5, "a");
    await addAgents(2, "c", "codex_local");
    const res = await city();
    expect(res.status).toBe(200);
    const { city: c, objects, roads, containerLinks, layoutVersion } = res.body;
    expect(c.companyId).toBe(companyId);
    expect(layoutVersion).toBe(1);
    expect(containerLinks).toEqual([]);
    expect(roads.length).toBeGreaterThan(0);
    // 7 civic buildings + 7 offices + the personal factory + one dorm per token provider
    const kinds = objects.map((o: { kind: string }) => o.kind);
    expect(kinds.filter((k: string) => k === "office")).toHaveLength(7);
    expect(kinds.filter((k: string) => k === "dorm")).toHaveLength(2);
    expect(kinds.filter((k: string) => k === "personal_factory")).toHaveLength(1);
    for (const k of CIVIC_KINDS) expect(kinds).toContain(k);
    const stored = await db.select().from(clipcityObjects).where(eq(clipcityObjects.companyId, companyId));
    expect(stored).toHaveLength(objects.length);
    expect(await db.select().from(clipcityRoadSegments)).toHaveLength(roads.length);
    // what the server saved is a valid layout: no overlaps with a one-cell margin, every building on a road
    expect(validateLayout(layoutFromPayload(res.body))).toEqual([]);
  });

  it("returns the same layout on later calls without generating again", async () => {
    await addAgents(4, "a");
    const first = (await city()).body;
    const second = (await city()).body;
    expect(second).toEqual(first);
    expect(await db.select().from(clipcityCities)).toHaveLength(1);
  });

  it("creates a single city when the first calls race", async () => {
    await addAgents(3, "a");
    const bodies = (await Promise.all(Array.from({ length: 4 }, () => city()))).map((r) => {
      expect(r.status).toBe(200);
      return r.body;
    });
    for (const b of bodies) expect(b).toEqual(bodies[0]);
    expect(await db.select().from(clipcityCities)).toHaveLength(1);
  });

  it("reads coordinates from the DB, not from a fresh generation", async () => {
    await addAgents(2, "a");
    const { objects } = (await city()).body;
    const office = objects.find((o: { kind: string }) => o.kind === "office");
    await db
      .update(clipcityObjects)
      .set({ anchorCol: office.anchorCol + 100, anchorRow: office.anchorRow + 50, locked: true })
      .where(and(eq(clipcityObjects.companyId, companyId), eq(clipcityObjects.entityId, office.entityId)));
    const moved = (await city()).body.objects.find((o: { entityId: string }) => o.entityId === office.entityId);
    expect([moved.anchorCol, moved.anchorRow, moved.locked]).toEqual([office.anchorCol + 100, office.anchorRow + 50, true]);
  });

  it("places new agents without moving the existing buildings and bumps the layout version", async () => {
    await addAgents(3, "a");
    const before = (await city()).body;
    const [fresh] = await addAgents(1, "new");
    const after = (await city()).body;
    expect(after.layoutVersion).toBe(before.layoutVersion + 1);
    for (const o of before.objects) expect(after.objects).toContainEqual(o);
    expect(after.objects.find((o: { entityId: string }) => o.entityId === fresh!.id)?.kind).toBe("office");
    expect(validateLayout(layoutFromPayload(after))).toEqual([]);
  });

  it("reports the entities left without a lot when the city is full, and stops retrying the write", async () => {
    await addAgents(1, "seed");
    const before = (await city()).body;
    expect(before.unplaced).toEqual([]);
    await addAgents(100, "crowd");
    const full = (await city()).body;
    expect(full.unplaced.length).toBeGreaterThan(0);
    expect(full.objects.length - before.objects.length + full.unplaced.length).toBe(100);
    for (const o of before.objects) expect(full.objects).toContainEqual(o);
    expect(validateLayout(layoutFromPayload(full))).toEqual([]);
    const placed = new Set(full.objects.map((o: { entityId: string }) => o.entityId));
    for (const u of full.unplaced) expect(placed.has(u.entityId)).toBe(false);
    // a later call with the same inventory writes nothing: same version, same list of entities left out
    const again = (await city()).body;
    expect(again.layoutVersion).toBe(full.layoutVersion);
    expect(again.unplaced).toEqual(full.unplaced);
    const [row] = await db.select({ v: clipcityCities.layoutVersion, u: clipcityCities.updatedAt }).from(clipcityCities).where(eq(clipcityCities.companyId, companyId));
    expect(row!.v).toBe(full.layoutVersion);
  });

  it("serves a 16×16 tile with only the objects and roads that touch it", async () => {
    await addAgents(6, "a");
    const full = (await city()).body;
    const res = await request(app()).get(`/api/companies/${companyId}/clipcity/tiles?col=0&row=0&size=16`);
    expect(res.status).toBe(200);
    expect(res.body.tile).toEqual({ col: 0, row: 0, size: 16 });
    const touches = (c0: number, r0: number, w: number, d: number) => c0 < 16 && r0 < 16 && c0 + w > 0 && r0 + d > 0;
    const expected = full.objects.filter((o: { anchorCol: number; anchorRow: number; width: number; depth: number }) => touches(o.anchorCol, o.anchorRow, o.width, o.depth));
    expect(res.body.objects).toHaveLength(expected.length);
    expect(res.body.objects.length).toBeGreaterThan(0);
    expect(res.body.objects.length).toBeLessThan(full.objects.length);
    for (const r of res.body.roads) expect(Math.min(r.fromCol, r.toCol) < 16 && Math.min(r.fromRow, r.toRow) < 16).toBe(true);
    // a second tile
    const next = await request(app()).get(`/api/companies/${companyId}/clipcity/tiles?col=1&row=0`);
    expect(next.body.tile).toEqual({ col: 1, row: 0, size: 16 });
  });

  it("rejects invalid tile coordinates", async () => {
    for (const q of ["col=-1&row=0", "col=a&row=0", "col=0&row=0&size=0", "col=0&row=0&size=999"]) {
      expect((await request(app()).get(`/api/companies/${companyId}/clipcity/tiles?${q}`)).status).toBe(400);
    }
  });

  it("answers 403 to anyone but the board", async () => {
    const agent = { type: "agent", agentId: "33333333-3333-4333-8333-333333333333", companyId, source: "agent_key" };
    expect((await city(agent)).status).toBe(403);
    expect((await request(app(agent)).get(`/api/companies/${companyId}/clipcity/tiles?col=0&row=0`)).status).toBe(403);
    expect((await city({ type: "none", source: "none" })).status).toBeGreaterThanOrEqual(401);
    expect((await city(board, otherCompanyId)).status).toBe(403);
    expect(await db.select().from(clipcityCities)).toHaveLength(0);
  });
});
