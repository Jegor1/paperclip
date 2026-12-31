import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clipcityCities,
  clipcityObjects,
  companies,
  createDb,
  issues,
  projects,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { clipcityRoutes } from "../routes/clipcity.js";
import { clipcityStateService } from "../services/clipcity-state.js";
import { errorHandler } from "../middleware/error-handler.js";

const companyId = "77777777-7777-4777-8777-777777777777";
const otherCompanyId = "88888888-8888-4888-8888-888888888888";
const board = { type: "board", userId: "alice", source: "session", companyIds: [companyId], memberships: [{ companyId, membershipRole: "owner", status: "active" }] };

/** SSE route `/stream` (T039, FR-030): snapshot on connect, then a diff for every recompute that changes something. */
describe("clipcity GET /stream", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  let server: http.Server;
  let port = 0;
  let actor: Record<string, unknown> = board;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-stream-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "City", issuePrefix: "CCS" },
      { id: otherCompanyId, name: "Other", issuePrefix: "CCT" },
    ]);
    const app = express();
    app.use((req, _res, next) => {
      req.actor = actor as never;
      next();
    });
    app.use("/api", clipcityRoutes(db));
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  }, 90_000);
  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    await database?.cleanup();
  });

  function open(company = companyId) {
    return new Promise<{ res: http.IncomingMessage; next: () => Promise<{ event: string; data: { stateVersion: number; states: Array<{ activity: string; openTasks: number }> } }>; close: () => void }>((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path: `/api/companies/${company}/clipcity/stream` }, (res) => {
        let buffer = "";
        const queue: string[] = [];
        let waiter: (() => void) | null = null;
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let at: number;
          while ((at = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            if (block.includes("event: ")) queue.push(block);
          }
          waiter?.();
        });
        const next = async () => {
          const deadline = Date.now() + 10_000;
          while (queue.length === 0) {
            if (Date.now() > deadline) throw new Error("no SSE event within 10 s");
            await new Promise<void>((r) => {
              waiter = r;
              setTimeout(r, 100);
            });
          }
          const block = queue.shift() as string;
          const event = /^event: (.*)$/m.exec(block)?.[1] ?? "";
          return { event, data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") };
        };
        resolve({ res, next, close: () => req.destroy() });
      });
      req.on("error", reject);
    });
  }

  it("risponde come event-stream senza cache e invia subito lo snapshot nominato «state»", async () => {
    const s = await open();
    expect(s.res.statusCode).toBe(200);
    expect(s.res.headers["content-type"]).toContain("text/event-stream");
    expect(String(s.res.headers["cache-control"])).toContain("no-cache");
    const first = await s.next();
    expect(first.event).toBe("state");
    expect(first.data.stateVersion).toBe(0);
    expect(first.data.states).toEqual([]);
    s.close();
  });

  it("un cambio in Paperclip arriva come differenza con stateVersion maggiore", async () => {
    const [project] = await db.insert(projects).values({ companyId, name: "Live" }).returning();
    const [city] = await db.insert(clipcityCities).values({ companyId, seed: "s", gridCols: 40, gridRows: 40 }).returning();
    await db.insert(clipcityObjects).values({ companyId, cityId: city.id, kind: "factory", entityType: "project", entityId: project.id, zone: "industrial", anchorCol: 2, anchorRow: 2, width: 3, depth: 3, spriteKey: "factory" });
    const state = clipcityStateService(db);
    await state.recomputeBuildingStates(companyId);
    const s = await open();
    const snapshot = await s.next();
    expect(snapshot.data.stateVersion).toBeGreaterThan(0);

    await db.insert(issues).values({ companyId, projectId: project.id, title: "Blocked one", status: "blocked" });
    await state.recomputeBuildingStates(companyId);
    const diff = await s.next();
    expect(diff.event).toBe("state");
    expect(diff.data.stateVersion).toBeGreaterThan(snapshot.data.stateVersion);
    expect(diff.data.states).toEqual([expect.objectContaining({ activity: "blocked", openTasks: 1 })]);
    s.close();
  });

  it("un'altra azienda non riceve le differenze", async () => {
    const s = await open(otherCompanyId);
    expect(s.res.statusCode).toBe(403);
    s.close();
  });

  it("403 per chi non è board", async () => {
    actor = { type: "agent", agentId: "99999999-9999-4999-8999-999999999999", companyId };
    try {
      const res = await request(`http://127.0.0.1:${port}`).get(`/api/companies/${companyId}/clipcity/state`);
      expect(res.status).toBe(403);
    } finally {
      actor = board;
    }
  });
});
