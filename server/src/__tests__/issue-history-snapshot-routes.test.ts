import { createHash, randomUUID } from "node:crypto";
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
  issues,
  principalPermissionGrants,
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
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(issues);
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
    await db.insert(companyMemberships).values([allowed!, denied!].map((agent) => ({
      companyId: company.id, principalType: "agent", principalId: agent.id,
      membershipRole: "member", status: "active" as const,
    })));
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
  });
});
