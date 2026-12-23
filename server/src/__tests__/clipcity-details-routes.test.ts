import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, clipcityCities, clipcityObjects, companies, createDb, issueComments, issues, projects, startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { clipcityRoutes } from "../routes/clipcity.js";
import { errorHandler } from "../middleware/error-handler.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const otherCompanyId = "22222222-2222-4222-8222-222222222222";
const board = { type: "board", userId: "alice", source: "session", companyIds: [companyId], memberships: [{ companyId, membershipRole: "owner", status: "active" }] };

describe("clipcity detail routes (T034)", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  let objectId: string;
  let projectId: string;
  let rootId: string;
  let childId: string;

  function app(actor: Record<string, unknown> = board) {
    const server = express();
    server.use((req, _res, next) => { req.actor = actor as never; next(); });
    server.use("/api", clipcityRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const url = (suffix: string) => `/api/companies/${companyId}/clipcity/${suffix}`;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-details-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([{ id: companyId, name: "City", issuePrefix: "CCY" }, { id: otherCompanyId, name: "Other", issuePrefix: "CCO" }]);
    const [project] = await db.insert(projects).values({ companyId, name: "A project" }).returning({ id: projects.id });
    projectId = project!.id;
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", role: "engineer", adapterType: "claude_local" }).returning({ id: agents.id });
    const [city] = await db.insert(clipcityCities).values({ companyId, seed: "detail", gridCols: 20, gridRows: 20 }).returning({ id: clipcityCities.id });
    const [object] = await db.insert(clipcityObjects).values({ companyId, cityId: city!.id, kind: "office", entityType: "agent", entityId: agent!.id, zone: "offices", anchorCol: 2, anchorRow: 2, width: 1, depth: 1, floors: 1, spriteKey: "kenney/office" }).returning({ id: clipcityObjects.id });
    objectId = object!.id;
    const [root] = await db.insert(issues).values({ companyId, projectId, title: "Build", status: "in_progress" }).returning({ id: issues.id });
    rootId = root!.id;
    const [child] = await db.insert(issues).values({ companyId, projectId, parentId: rootId, title: "Step", status: "done" }).returning({ id: issues.id });
    childId = child!.id;
    await db.insert(issueComments).values({ companyId, issueId: childId, body: "Done", authorAgentId: agent!.id });
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); }, 30_000);

  it("returns the selected interior and its stations with no other company data", async () => {
    const res = await request(app()).get(url(`interiors/${objectId}`));
    expect(res.status).toBe(200);
    expect(res.body.kit).toBe("office");
    expect(res.body.stations).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: expect.any(String) })]));
    expect(res.body.sites).toEqual([]);
    expect(res.body.progress).toEqual([]);
  });

  it("builds a parentId tree and counts project progress", async () => {
    const res = await request(app()).get(url(`projects/${projectId}/tree`));
    expect(res.status).toBe(200);
    expect(res.body.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: rootId, parentId: null, color: "yellow" }),
      expect.objectContaining({ id: childId, parentId: rootId, color: "green" }),
    ]));
    expect(res.body.progress).toEqual({ done: 1, total: 2 });
  });

  it("returns task description, ordered messages and its project tree", async () => {
    const res = await request(app()).get(url(`tasks/${childId}/detail`));
    expect(res.status).toBe(200);
    expect(res.body.issue).toMatchObject({ id: childId, title: "Step", projectId });
    expect(res.body.messages).toEqual([expect.objectContaining({ body: "Done" })]);
    expect(res.body.tree.nodes).toHaveLength(2);
  });

  it("enforces board and company access on all three endpoints", async () => {
    for (const suffix of [`interiors/${objectId}`, `projects/${projectId}/tree`, `tasks/${childId}/detail`]) {
      expect((await request(app({ type: "agent", companyId, source: "agent_key" })).get(url(suffix))).status).toBe(403);
      expect((await request(app()).get(`/api/companies/${otherCompanyId}/clipcity/${suffix}`)).status).toBe(403);
    }
    expect((await request(app()).get(url(`interiors/${rootId}`))).status).toBe(404);
  });
});
