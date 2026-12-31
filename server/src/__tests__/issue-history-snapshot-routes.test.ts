import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issueAccessGrants,
  issues,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { actorMiddleware } from "../middleware/auth.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
let activityRoutes: typeof import("../routes/activity.js").activityRoutes;

async function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", activityRoutes(db));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status ?? 500).json({ error: error.message ?? "Internal server error" });
  });
  return app;
}

function createAuthenticatedApp(db: Db) {
  const app = express();
  app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
  app.use("/api", activityRoutes(db));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status ?? 500).json({ error: error.message ?? "Internal server error" });
  });
  return app;
}

describePostgres("issue history snapshot route", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    ({ activityRoutes } = await import("../routes/activity.js"));
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-history-snapshot-");
    db = createDb(tempDb.connectionString);
  });

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(principalPermissionGrants);
    await db.delete(agentApiKeys);
    await db.delete(issueAccessGrants);
    await db.delete(projectAccessMembers);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => tempDb?.cleanup());

  it("reconstructs historical status, grants only to the permitted agent", async () => {
    const company = await db.insert(companies).values({
      name: "History Company",
      issuePrefix: `HI${randomUUID().slice(0, 6).toUpperCase()}`,
    }).returning().then((rows) => rows[0]!);
    const [allowed, denied] = await db.insert(agents).values([1, 2].map((i) => ({
      companyId: company.id, name: `Agent ${i}`, role: "engineer", status: "active" as const,
      adapterType: "process", adapterConfig: {}, runtimeConfig: {},
    }))).returning();
    await db.insert(principalPermissionGrants).values({
      companyId: company.id, principalType: "agent", principalId: allowed!.id,
      permissionKey: "audit:view_issue_history", scope: null, grantedByUserId: null,
    });
    const issue = await db.insert(issues).values({
      companyId: company.id, identifier: `${company.issuePrefix}-1`, title: "Fermo",
      status: "done", priority: "medium", createdAt: new Date("2026-12-20T00:00:00Z"),
    }).returning().then((rows) => rows[0]!);
    const withoutHistory = await db.insert(issues).values({
      companyId: company.id, identifier: `${company.issuePrefix}-2`, title: "Senza eventi",
      status: "done", priority: "medium", createdAt: new Date("2026-12-20T00:00:00Z"),
    }).returning().then((rows) => rows[0]!);
    const log = (at: string, action: string, prev: string | null, next: string) => db.insert(activityLog).values({
      companyId: company.id, actorType: "agent", actorId: allowed!.id, action,
      entityType: "issue", entityId: issue.id,
      details: { status: next, ...(prev ? { _previous: { status: prev } } : {}) },
      createdAt: new Date(at),
    });
    await log("2026-12-20T00:00:00Z", "issue.created", null, "todo");
    await log("2026-12-26T23:00:00Z", "issue.checked_out", "todo", "in_progress");
    await log("2026-12-27T03:00:00Z", "issue.updated", "in_progress", "blocked");
    // The current row is done, but no later event can justify using it for the window.

    const url = `/api/companies/${company.id}/issues/history-snapshot?from=2026-12-26T21:00:00Z&to=2026-12-27T07:00:00Z`;
    const ok = await request(await createApp(db, {
      type: "agent", agentId: allowed!.id, companyId: company.id, runId: null, source: "agent_jwt",
    })).get(url);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.items).toHaveLength(2);
    const item = ok.body.items.find((row: { issueId: string }) => row.issueId === issue.id);
    expect(item).toMatchObject({ statusAtFrom: "todo", statusAtTo: "blocked" });
    expect(item.transitions).toHaveLength(2);
    expect(item.lastProgressAt).toBeTruthy();
    expect(ok.body.items.find((row: { issueId: string }) => row.issueId === withoutHistory.id))
      .toMatchObject({ statusAtFrom: null, statusAtTo: null });
    expect(ok.body.historyComplete).toBe(false);

    const no = await request(await createApp(db, {
      type: "agent", agentId: denied!.id, companyId: company.id, runId: null, source: "agent_jwt",
    })).get(url);
    expect(no.status).toBe(403);
    const audit = await request(await createApp(db, {
      type: "agent", agentId: allowed!.id, companyId: company.id, runId: null, source: "agent_jwt",
    })).get(`/api/companies/${company.id}/audit/agent-actions`);
    expect(audit.status).toBe(403);

    await db.insert(authUsers).values({
      id: "history-owner", name: "History owner", email: "history-owner@example.test",
      createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId: company.id, principalType: "user", principalId: "history-owner",
      membershipRole: "member", status: "active",
    });
    const permittedToken = `pc_test_${randomUUID()}`;
    const deniedToken = `pc_test_${randomUUID()}`;
    await db.insert(agentApiKeys).values([
      { companyId: company.id, agentId: allowed!.id, name: "permitted", responsibleUserId: "history-owner",
        keyHash: createHash("sha256").update(permittedToken).digest("hex") },
      { companyId: company.id, agentId: denied!.id, name: "denied", responsibleUserId: "history-owner",
        keyHash: createHash("sha256").update(deniedToken).digest("hex") },
    ]);
    const authenticatedApp = createAuthenticatedApp(db);
    const authenticatedSnapshot = await request(authenticatedApp).get(url)
      .set("Authorization", `Bearer ${permittedToken}`);
    expect(authenticatedSnapshot.status).toBe(200);
    const authenticatedDenied = await request(authenticatedApp).get(url)
      .set("Authorization", `Bearer ${deniedToken}`);
    expect(authenticatedDenied.status).toBe(403);
    const authenticatedAudit = await request(authenticatedApp)
      .get(`/api/companies/${company.id}/audit/agent-actions`)
      .set("Authorization", `Bearer ${permittedToken}`);
    expect(authenticatedAudit.status).toBe(403);
    await db.insert(principalPermissionGrants).values({ companyId: company.id,
      principalType: "user", principalId: "history-owner", permissionKey: "audit:view_agent_actions" });
    const boardApp = await createApp(db, { type: "board", userId: "history-owner",
      source: "session", companyIds: [company.id] });
    expect((await request(boardApp).get(url)).status).toBe(403);
    await db.insert(principalPermissionGrants).values({ companyId: company.id,
      principalType: "user", principalId: "history-owner", permissionKey: "audit:view_issue_history" });
    expect((await request(boardApp).get(url)).status).toBe(200);
  });

  it("intersects agent and responsible-user ACLs before filtering and paging", async () => {
    const company = await db.insert(companies).values({ name: "Private history", issuePrefix: "PH" }).returning().then(rows => rows[0]!);
    const agent = await db.insert(agents).values({ companyId: company.id, name: "Reader", adapterType: "process" }).returning().then(rows => rows[0]!);
    await db.insert(principalPermissionGrants).values({ companyId: company.id, principalType: "agent", principalId: agent.id, permissionKey: "audit:view_issue_history" });
    await db.insert(authUsers).values({ id: "history-reader", name: "Reader", email: "history-reader@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: "history-reader", membershipRole: "member", status: "active" });
    const project = await db.insert(projects).values({ companyId: company.id, name: "Hidden", visibility: "private" }).returning().then(rows => rows[0]!);
    const [root, child, hidden, projectTask] = await db.insert(issues).values([
      { companyId: company.id, title: "root", visibility: "private", createdByUserId: "other", createdAt: new Date("2026-12-20T00:00:00Z") },
      { companyId: company.id, title: "child", visibility: "private", createdByUserId: "other", createdAt: new Date("2026-12-20T00:00:00Z") },
      { companyId: company.id, title: "hidden", visibility: "private", createdByUserId: "other", createdAt: new Date("2026-12-20T00:00:00Z") },
      { companyId: company.id, title: "project", projectId: project.id, createdByUserId: "other", createdAt: new Date("2026-12-20T00:00:00Z") },
    ]).returning();
    await db.update(issues).set({ privacyParentIssueId: root!.id }).where(eq(issues.id, child!.id));
    await db.insert(issueAccessGrants).values([
      { issueId: root!.id, subjectType: "agent", subjectId: agent.id, source: "explicit" },
      { issueId: root!.id, subjectType: "user", subjectId: "history-reader", source: "explicit" },
      { issueId: hidden!.id, subjectType: "agent", subjectId: agent.id, source: "explicit" },
    ]);
    await db.insert(projectAccessMembers).values([
      { companyId: company.id, projectId: project.id, subjectType: "agent", subjectId: agent.id },
      { companyId: company.id, projectId: project.id, subjectType: "user", subjectId: "history-reader" },
    ]);
    const actor = { type: "agent" as const, agentId: agent.id, companyId: company.id,
      onBehalfOfUserId: "history-reader",
      onBehalfOfMemberships: [{ companyId: company.id, status: "active" as const, membershipRole: "member" as const }],
      runId: null, source: "agent_jwt" as const };
    const app = await createApp(db, actor);
    const url = `/api/companies/${company.id}/issues/history-snapshot?from=2026-12-26T21:00:00Z&to=2026-12-27T07:00:00Z`;
    const result = await request(app).get(url);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.items.map((row: { issueId: string }) => row.issueId).sort())
      .toEqual([root!.id, child!.id, projectTask!.id].sort());
    expect(result.body.items.some((row: { issueId: string }) => row.issueId === hidden!.id)).toBe(false);
    const filtered = await request(app).get(`${url}&projectId=${project.id}`);
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.items.map((row: { issueId: string }) => row.issueId)).toEqual([projectTask!.id]);
    await db.delete(projectAccessMembers).where(eq(projectAccessMembers.subjectType, "user"));
    const revoked = await request(app).get(`${url}&projectId=${project.id}`);
    expect(revoked.body.items).toEqual([]);
  });

  it("pages exactly and caps in-window transitions per task", async () => {
    const company = await db.insert(companies).values({ name: "Bounded history", issuePrefix: "BH" }).returning().then(rows => rows[0]!);
    const agent = await db.insert(agents).values({ companyId: company.id, name: "Reader", adapterType: "process" }).returning().then(rows => rows[0]!);
    await db.insert(principalPermissionGrants).values({ companyId: company.id, principalType: "agent", principalId: agent.id, permissionKey: "audit:view_issue_history" });
    const tasks = await db.insert(issues).values(Array.from({ length: 101 }, (_, index) => ({
      companyId: company.id, title: `Task ${index}`, createdAt: new Date("2026-12-20T00:00:00Z"),
    }))).returning();
    const privateProject = await db.insert(projects).values({ companyId: company.id,
      name: "Private page project", visibility: "private" }).returning().then(rows => rows[0]!);
    const hiddenTasks = await db.insert(issues).values([
      { companyId: company.id, title: "Private task", visibility: "private", createdAt: new Date("2026-12-20T00:00:00Z") },
      { companyId: company.id, title: "Private project task", projectId: privateProject.id, createdAt: new Date("2026-12-20T00:00:00Z") },
    ]).returning();
    const target = tasks[0]!;
    await db.insert(activityLog).values(Array.from({ length: 53 }, (_, index) => ({
      companyId: company.id, actorType: "agent", actorId: agent.id, action: "issue.updated",
      entityType: "issue", entityId: target.id,
      details: { status: "blocked", _previous: { status: "todo" } },
      createdAt: new Date(Date.parse("2026-12-26T21:00:00Z") + (index + 1) * 60_000),
    })));
    await db.insert(activityLog).values([
      { companyId: company.id, actorType: "agent", actorId: agent.id, action: "issue.created",
        entityType: "issue", entityId: target.id, details: { status: "todo" },
        createdAt: new Date("2026-12-20T00:00:00Z") },
      { companyId: company.id, actorType: "agent", actorId: agent.id, action: "issue.updated",
        entityType: "issue", entityId: target.id, details: { status: "done", _previous: { status: "blocked" } },
        createdAt: new Date("2026-12-27T08:00:00Z") },
    ]);
    const app = await createApp(db, { type: "agent", agentId: agent.id, companyId: company.id, runId: null, source: "agent_jwt" });
    const url = `/api/companies/${company.id}/issues/history-snapshot?from=2026-12-26T21:00:00Z&to=2026-12-27T07:00:00Z`;
    const first = await request(app).get(url);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.items).toHaveLength(100);
    expect(first.body.truncated).toBe(true);
    expect(first.body.nextCursor).toBeTruthy();
    const second = await request(app).get(`${url}&after=${first.body.nextCursor}`);
    expect(second.status).toBe(200);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.truncated).toBe(false);
    expect(second.body.nextCursor).toBeNull();
    expect(new Set([...first.body.items, ...second.body.items].map(row => row.issueId)).size).toBe(101);
    expect([...first.body.items, ...second.body.items].some(row => hiddenTasks.some(hidden => hidden.id === row.issueId))).toBe(false);
    const eventTask = [...first.body.items, ...second.body.items].find(row => row.issueId === target.id);
    expect(eventTask.transitions).toHaveLength(50);
    expect(eventTask.transitionsTruncated).toBe(true);
    expect(eventTask.statusAtFrom).toBe("todo");
    expect(eventTask.statusAtTo).toBe("blocked");
    expect(eventTask.lastProgressAt).toBe("2026-12-26T21:53:00.000Z");
    expect(eventTask).not.toHaveProperty("title");
    expect(eventTask).not.toHaveProperty("lastProgressAction");
    expect(eventTask.transitions[0]).not.toHaveProperty("actorType");
    await db.delete(issues).where(eq(issues.id, tasks[100]!.id));
    const exactlyFull = await request(app).get(url);
    expect(exactlyFull.body.items).toHaveLength(100);
    expect(exactlyFull.body.truncated).toBe(false);
    expect(exactlyFull.body.nextCursor).toBeNull();
  });
});
