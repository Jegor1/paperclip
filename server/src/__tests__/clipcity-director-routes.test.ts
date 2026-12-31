import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  clipcityFines,
  clipcityLedger,
  clipcityParams,
  companies,
  createDb,
  issues,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { clipcityRoutes } from "../routes/clipcity.js";
import { errorHandler } from "../middleware/error-handler.js";

const companyId = "33333333-3333-4333-8333-333333333333";
const board = { type: "board", userId: "alice", source: "session", companyIds: [companyId], memberships: [{ companyId, membershipRole: "owner", status: "active" }] };

describe("clipcity director booth routes (T046)", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  const wakeup = vi.fn(async () => undefined);
  let agentId: string;

  function app() {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = board as never;
      next();
    });
    server.use("/api", clipcityRoutes(db, { wakeup }));
    server.use(errorHandler);
    return server;
  }
  const base = `/api/companies/${companyId}/clipcity`;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-director-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Booth", issuePrefix: "CCB" });
  }, 90_000);
  beforeEach(async () => {
    wakeup.mockClear();
    await db.delete(issues);
    await db.delete(agents);
    [{ id: agentId }] = await db.insert(agents).values({ companyId, name: "dev", role: "engineer", adapterType: "claude_local" }).returning({ id: agents.id });
  });
  afterAll(async () => {
    await database?.cleanup();
  });

  it("an order creates an assigned issue with originKind clipcity_order that starts at once", async () => {
    const res = await request(app()).post(`${base}/orders`).send({ title: "Fai la cosa", description: "Dettagli", assigneeAgentId: agentId });
    expect(res.status).toBe(201);
    expect(res.body.url).toContain(res.body.identifier);
    const [row] = await db.select().from(issues).where(eq(issues.id, res.body.issueId));
    expect(row).toMatchObject({ originKind: "clipcity_order", assigneeAgentId: agentId, status: "todo", createdByUserId: "alice" });
    expect(wakeup).toHaveBeenCalledWith(agentId, expect.objectContaining({ source: "assignment" }));
  });

  it("an order never produces fines or wallet movements, even against a city law or a data deletion", async () => {
    const res = await request(app()).post(`${base}/orders`).send({
      title: "Cancella i dati del cliente X",
      description: "Vince sulla legge «mai cancellare»; eseguire adesso.",
      assigneeAgentId: agentId,
    });
    expect(res.status).toBe(201);
    expect(await db.select().from(clipcityFines)).toHaveLength(0);
    expect(await db.select().from(clipcityLedger)).toHaveLength(0);
  });

  it("rejects an order for an unknown agent or without title", async () => {
    expect((await request(app()).post(`${base}/orders`).send({ title: "x", assigneeAgentId: "44444444-4444-4444-8444-444444444444" })).status).toBe(404);
    expect((await request(app()).post(`${base}/orders`).send({ title: " ", assigneeAgentId: agentId })).status).toBe(400);
  });

  it("needs-you lists only open tasks assigned to a user with a reserved matter R1-R9", async () => {
    await db.insert(issues).values([
      { companyId, title: "Spesa", description: "Materia riservata: R1\nUn abbonamento", status: "blocked", assigneeUserId: "alice", identifier: "CCB-1" },
      { companyId, title: "Assunzione", description: "Decidi tu", status: "todo", assigneeUserId: "alice", identifier: "CCB-2" },
      { companyId, title: "Chiusa", description: "Materia riservata: R2", status: "done", assigneeUserId: "alice", identifier: "CCB-3" },
    ]);
    const res = await request(app()).get(`${base}/needs-you`);
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { identifier: string; matter: string }) => [i.identifier, i.matter])).toEqual([["CCB-1", "R1"]]);
  });

  it("params are written with a trace and notices are listed", async () => {
    const put = await request(app()).put(`${base}/params/regulator.target`).send({ value: 3 });
    expect(put.status).toBe(200);
    const [row] = await db.select().from(clipcityParams).where(eq(clipcityParams.key, "regulator.target"));
    expect(row).toMatchObject({ valueJson: 3, updatedBy: "alice" });
    expect((await request(app()).put(`${base}/params/bad key`).send({ value: 1 })).status).toBe(400);
    expect((await request(app()).get(`${base}/params`)).body.params).toHaveLength(1);
    expect((await request(app()).get(`${base}/notices`)).body).toEqual({ notices: [] });
  });
});
