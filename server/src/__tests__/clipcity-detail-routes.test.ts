import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  clipcityCities,
  clipcityObjects,
  companies,
  createDb,
  issueComments,
  issues,
  projects,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { clipcityRoutes } from "../routes/clipcity.js";
import { errorHandler } from "../middleware/error-handler.js";

const companyId = "33333333-3333-4333-8333-333333333333";
const otherCompanyId = "44444444-4444-4444-8444-444444444444";
const board = { type: "board", userId: "alice", source: "session", companyIds: [companyId], memberships: [{ companyId, membershipRole: "owner", status: "active" }] };
const agentActor = { type: "agent", agentId: "55555555-5555-4555-8555-555555555555", companyId };

describe("clipcity /interiors, /projects/:id/tree, /tasks/:id/detail (T034)", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  const ids = {} as Record<string, string>;

  const get = (path: string, actor: Record<string, unknown> = board, company = companyId) => {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = actor as never;
      next();
    });
    server.use("/api", clipcityRoutes(db));
    server.use(errorHandler);
    return request(server).get(`/api/companies/${company}/clipcity${path}`);
  };

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-detail-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "City", issuePrefix: "CCD" },
      { id: otherCompanyId, name: "Other", issuePrefix: "CCE" },
    ]);
    const [agent] = await db.insert(agents).values({ companyId, name: "Dev", role: "engineer", adapterType: "claude_local" }).returning();
    const [project] = await db.insert(projects).values({ companyId, name: "Alpha" }).returning();
    const [foreignProject] = await db.insert(projects).values({ companyId: otherCompanyId, name: "Foreign" }).returning();
    const [root] = await db.insert(issues).values({ companyId, projectId: project.id, title: "Root", status: "in_progress", assigneeAgentId: agent.id, description: "radice" }).returning();
    const [child] = await db.insert(issues).values({ companyId, projectId: project.id, parentId: root.id, title: "Child", status: "blocked" }).returning();
    const [leaf] = await db.insert(issues).values({ companyId, projectId: project.id, parentId: child.id, title: "Leaf", status: "done" }).returning();
    const [foreign] = await db.insert(issues).values({ companyId: otherCompanyId, projectId: foreignProject.id, title: "Foreign task" }).returning();
    await db.insert(issueComments).values([
      { companyId, issueId: child.id, authorAgentId: agent.id, body: "primo", createdAt: new Date("2026-12-01T10:00:00Z") },
      { companyId, issueId: child.id, authorUserId: "alice", body: "secondo", createdAt: new Date("2026-12-01T10:05:00Z") },
    ]);
    const [city] = await db.insert(clipcityCities).values({ companyId, seed: "t", gridCols: 40, gridRows: 40 } as never).returning();
    const [obj] = await db
      .insert(clipcityObjects)
      .values({ companyId, cityId: city.id, kind: "office", entityType: "project", entityId: project.id, zone: "work", anchorCol: 4, anchorRow: 4, width: 3, depth: 3, spriteKey: "office" })
      .returning();
    Object.assign(ids, { agent: agent.id, project: project.id, root: root.id, child: child.id, leaf: leaf.id, foreign: foreign.id, foreignProject: foreignProject.id, obj: obj.id });
  }, 90_000);
  afterAll(async () => {
    await database?.cleanup();
  });

  it("tree: albero dei task da parentId con stato e colore", async () => {
    const res = await get(`/projects/${ids.project}/tree`);
    expect(res.status).toBe(200);
    const nodes = res.body.nodes as Array<{ id: string; parentId: string | null; title: string; status: string; color: string; depth: number }>;
    expect(nodes.map((n) => n.title)).toEqual(["Root", "Child", "Leaf"]);
    expect(nodes.map((n) => n.depth)).toEqual([0, 1, 2]);
    expect(nodes[1].parentId).toBe(ids.root);
    expect(new Set(nodes.map((n) => n.color)).size).toBe(3);
  });

  it("tree: 404 per un progetto di un'altra azienda, 400 per id non valido", async () => {
    expect((await get(`/projects/${ids.foreignProject}/tree`)).status).toBe(404);
    expect((await get(`/projects/non-un-uuid/tree`)).status).toBe(400);
  });

  it("detail: descrizione, storico messaggi in ordine, albero", async () => {
    const res = await get(`/tasks/${ids.child}/detail`);
    expect(res.status).toBe(200);
    expect(res.body.issue).toMatchObject({ id: ids.child, title: "Child", status: "blocked" });
    expect(res.body.messages.map((m: { body: string }) => m.body)).toEqual(["primo", "secondo"]);
    expect(res.body.messages[0].author).toMatchObject({ type: "agent", id: ids.agent });
    expect(res.body.tree.nodes.map((n: { title: string }) => n.title)).toEqual(["Root", "Child", "Leaf"]);
  });

  it("detail: 404 per task di un'altra azienda", async () => {
    expect((await get(`/tasks/${ids.foreign}/detail`)).status).toBe(404);
  });

  it("interiors: kit, postazioni, cantieri e avanzamento del progetto", async () => {
    const res = await get(`/interiors/${ids.obj}`);
    expect(res.status).toBe(200);
    expect(res.body.kit).toBe("office");
    expect(res.body.stations).toEqual([expect.objectContaining({ agentId: ids.agent, name: "Dev" })]);
    expect(res.body.sites.map((s: { title: string }) => s.title)).toEqual(["Child"]);
    expect(res.body.progress).toEqual([expect.objectContaining({ projectId: ids.project, done: 1, total: 3 })]);
  });

  it("interiors: 404 per oggetto sconosciuto", async () => {
    expect((await get(`/interiors/66666666-6666-4666-8666-666666666666`)).status).toBe(404);
  });

  it("il lavoro privato non compare in albero, dettaglio e interni (AGE-10996)", async () => {
    const [secret] = await db.insert(issues).values({ companyId, projectId: ids.project, title: "Secret", status: "blocked", visibility: "private" }).returning();
    const [hiddenProject] = await db.insert(projects).values({ companyId, name: "Private", visibility: "private" }).returning();
    expect((await get(`/projects/${ids.project}/tree`)).body.nodes.map((n: { title: string }) => n.title)).not.toContain("Secret");
    expect((await get(`/tasks/${secret.id}/detail`)).status).toBe(404);
    expect((await get(`/projects/${hiddenProject.id}/tree`)).status).toBe(404);
    expect((await get(`/interiors/${ids.obj}`)).body.sites.map((s: { title: string }) => s.title)).toEqual(["Child"]);
  });

  it("403 per non-board e per altra azienda", async () => {
    expect((await get(`/projects/${ids.project}/tree`, agentActor)).status).toBe(403);
    expect((await get(`/projects/${ids.project}/tree`, board, otherCompanyId)).status).toBe(403);
  });
});
