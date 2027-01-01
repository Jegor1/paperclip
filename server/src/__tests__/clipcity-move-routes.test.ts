import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  clipcityCities,
  clipcityObjects,
  companies,
  createDb,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { clipcityRoutes } from "../routes/clipcity.js";
import { errorHandler } from "../middleware/error-handler.js";
import { validateLayout, validateMove } from "../services/clipcity-generator/index.js";
import { layoutFromPayload } from "../services/clipcity.js";

const companyId = "33333333-3333-4333-8333-333333333333";
type Actor = Record<string, unknown>;
const board: Actor = { type: "board", userId: "alice", source: "session", companyIds: [companyId], memberships: [{ companyId, membershipRole: "owner", status: "active" }] };

describe("clipcity PATCH /objects/:id (T050)", () => {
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
  const base = `/api/companies/${companyId}/clipcity`;
  const city = () => request(app()).get(`${base}/city`);
  const patch = (id: string, body: unknown, actor?: Actor) => request(app(actor)).patch(`${base}/objects/${id}`).send(body as object);

  async function seed() {
    await db.insert(agents).values(Array.from({ length: 6 }, (_, i) => ({ companyId, name: `a-${i}`, role: i % 2 ? "engineer" : "qa", adapterType: "claude_local" })));
    return (await city()).body;
  }
  function freeSpot(body: Awaited<ReturnType<typeof seed>>, id: string) {
    const layout = layoutFromPayload(body);
    const o = body.objects.find((x: { id: string }) => x.id === id);
    const stable = `${o.entityType}:${o.entityId}`;
    for (let r = 0; r < layout.cityRows; r++)
      for (let c = 0; c < layout.cityCols; c++) {
        const res = validateMove(layout, stable, c, r);
        if (res.ok && (c !== o.anchorCol || r !== o.anchorRow)) return { col: c, row: r };
      }
    throw new Error("no spot");
  }
  const office = (body: { objects: { kind: string; id: string; locked: boolean }[] }) => body.objects.find((o) => o.kind === "office")!;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-move-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Move", issuePrefix: "CCM" });
  }, 90_000);
  beforeEach(async () => {
    await db.delete(clipcityCities);
    await db.delete(agents);
  });
  afterAll(async () => {
    await database?.cleanup();
  }, 30_000);

  it("200: moves the object, sets locked = true and bumps layout_version in one transaction", async () => {
    const body = await seed();
    const o = office(body);
    const spot = freeSpot(body, o.id);
    const res = await patch(o.id, { anchorCol: spot.col, anchorRow: spot.row, layoutVersion: body.layoutVersion });
    expect(res.status).toBe(200);
    expect(res.body.object).toMatchObject({ id: o.id, anchorCol: spot.col, anchorRow: spot.row, locked: true });
    expect(res.body.layoutVersion).toBe(body.layoutVersion + 1);
    expect(res.body.roadsAdded).toEqual([]);
    expect(res.body.roadsRemoved).toEqual([]);
    const [row] = await db.select().from(clipcityObjects).where(eq(clipcityObjects.id, o.id));
    expect(row).toMatchObject({ anchorCol: spot.col, anchorRow: spot.row, locked: true });
    const after = (await city()).body;
    expect(after.layoutVersion).toBe(body.layoutVersion + 1);
    expect(validateLayout(layoutFromPayload(after))).toEqual([]);
  });

  it("409: a stale layoutVersion changes nothing", async () => {
    const body = await seed();
    const o = office(body);
    const spot = freeSpot(body, o.id);
    const res = await patch(o.id, { anchorCol: spot.col, anchorRow: spot.row, layoutVersion: body.layoutVersion + 5 });
    expect(res.status).toBe(409);
    const [row] = await db.select().from(clipcityObjects).where(eq(clipcityObjects.id, o.id));
    expect(row).toMatchObject({ anchorCol: o.anchorCol, anchorRow: o.anchorRow, locked: false });
    expect((await city()).body.layoutVersion).toBe(body.layoutVersion);
  });

  /** First cell where validateMove refuses with `reason`, found on the real layout. */
  function refusedSpot(body: Awaited<ReturnType<typeof seed>>, id: string, reason: string) {
    const layout = layoutFromPayload(body);
    const o = body.objects.find((x: { id: string }) => x.id === id);
    const stable = `${o.entityType}:${o.entityId}`;
    for (let r = 0; r < layout.cityRows; r++)
      for (let c = 0; c < layout.cityCols; c++) {
        const res = validateMove(layout, stable, c, r);
        if (!res.ok && res.reason === reason) return { anchorCol: c, anchorRow: r };
      }
    return null;
  }

  it("422 with the reason: occupied, overlap, disconnects; nothing is written", async () => {
    const body = await seed();
    const o = office(body);
    const layout = layoutFromPayload(body);
    const road = layout.roads[0]!;
    const other = body.objects.find((x: { id: string }) => x.id !== o.id)!;
    const disconnects = refusedSpot(body, o.id, "disconnects");
    expect(disconnects, "the layout has a free cell away from every road").not.toBeNull();
    const cases: [string, { anchorCol: number; anchorRow: number }][] = [
      ["occupied", { anchorCol: road.fromCol, anchorRow: road.fromRow }],
      ["occupied", { anchorCol: -1, anchorRow: 0 }],
      ["overlap", { anchorCol: other.anchorCol, anchorRow: other.anchorRow }],
      ["disconnects", disconnects!],
    ];
    for (const [reason, at] of cases) {
      const res = await patch(o.id, { ...at, layoutVersion: body.layoutVersion });
      expect(res.status, reason).toBe(422);
      expect(res.body.details?.reason ?? res.body.reason, reason).toBe(reason);
    }
    const [row] = await db.select().from(clipcityObjects).where(eq(clipcityObjects.id, o.id));
    expect(row).toMatchObject({ anchorCol: o.anchorCol, anchorRow: o.anchorRow, locked: false });
    expect((await city()).body.layoutVersion).toBe(body.layoutVersion);
  });

  it("422 water", async () => {
    const body = await seed();
    const o = office(body);
    const spot = refusedSpot(body, o.id, "water");
    expect(spot, "the seeded city has water to move onto").not.toBeNull();
    const res = await patch(o.id, { ...spot!, layoutVersion: body.layoutVersion });
    expect(res.status).toBe(422);
    expect(res.body.details?.reason ?? res.body.reason).toBe("water");
  });

  it("400 on a malformed body, 404 on an unknown object, 403 without access", async () => {
    const body = await seed();
    const o = office(body);
    expect((await patch(o.id, { anchorCol: "x", anchorRow: 1, layoutVersion: 1 })).status).toBe(400);
    expect((await patch("00000000-0000-4000-8000-000000000000", { anchorCol: 1, anchorRow: 1, layoutVersion: body.layoutVersion })).status).toBe(404);
    const stranger: Actor = { type: "board", userId: "bob", source: "session", companyIds: [], memberships: [] };
    expect((await patch(o.id, { anchorCol: 1, anchorRow: 1, layoutVersion: body.layoutVersion }, stranger)).status).toBe(403);
  });

  it("locked objects do not move when new entities are added later (FR-022)", async () => {
    const body = await seed();
    const o = office(body);
    const spot = freeSpot(body, o.id);
    expect((await patch(o.id, { anchorCol: spot.col, anchorRow: spot.row, layoutVersion: body.layoutVersion })).status).toBe(200);
    const before = (await city()).body;
    await db.insert(agents).values(Array.from({ length: 12 }, (_, i) => ({ companyId, name: `n-${i}`, role: "engineer", adapterType: "claude_local" })));
    const after = (await city()).body;
    expect(after.layoutVersion).toBeGreaterThan(before.layoutVersion);
    const kept = after.objects.find((x: { id: string }) => x.id === o.id);
    expect(kept).toMatchObject({ anchorCol: spot.col, anchorRow: spot.row, locked: true });
    for (const b of before.objects) {
      const a = after.objects.find((x: { id: string }) => x.id === b.id);
      expect([a.anchorCol, a.anchorRow]).toEqual([b.anchorCol, b.anchorRow]);
    }
  });
});
