import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { activityLog, agentConfigRevisions, agentProxyApprovals, agents, authUsers, cliAuthChallenges, companies, companyMemberships, createDb, getEmbeddedPostgresTestSupport, heartbeatRuns, issues, startEmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { agentConfigurationRevision } from "../lib/agent-configuration-revision.js";
import { agentProxyApprovalService, applyProxyEnvironment } from "./agent-proxy-approvals.js";
import { agentProxyApprovalRoutes } from "../routes/agent-proxy-approvals.js";
import { errorHandler } from "../middleware/index.js";

const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const databaseSuite = support.supported ? describe : describe.skip;

it("merges the fixed proxy action without dropping unrelated environment or configuration fields", () => {
  const config = { cwd: "/fixture", env: { NO_PROXY: "localhost", OTHER: { type: "secret_ref", secretId: "fixture" } } };
  const result = applyProxyEnvironment(config);
  expect(result).toEqual({ ...config, env: { ...config.env,
    HTTP_PROXY: "http://127.0.0.1:31337", HTTPS_PROXY: "http://127.0.0.1:31337",
    http_proxy: "http://127.0.0.1:31337", https_proxy: "http://127.0.0.1:31337",
  } });
  expect(config.env).toEqual({ NO_PROXY: "localhost", OTHER: { type: "secret_ref", secretId: "fixture" } });
});

databaseSuite("persistent agent proxy approvals (real PostgreSQL fixture)", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  beforeAll(async () => {
    if (external) db = createDb(external);
    else { temporary = await startEmbeddedPostgresTestDatabase("agent-proxy-approval-"); db = createDb(temporary.connectionString); }
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), userId = randomUUID(), otherUserId = randomUUID();
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: "Fixture", issuePrefix: `P${companyId.slice(0, 7)}` });
    await db.insert(authUsers).values([userId, otherUserId].map(id => ({ id, name: "Board fixture", email: `${id}@example.invalid`, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Archivio 3", adapterType: "codex_local",
      adapterConfig: { cwd: "/fixture", env: { NO_PROXY: { type: "plain", value: "localhost" },
        OTHER: { type: "plain", value: "kept" } } } });
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const [issue] = await db.insert(issues).values({ companyId, title: "Fixture approval" }).returning();
    const [approval] = await db.insert(agentProxyApprovals).values({ companyId, issueId: issue.id, agentId, agentName: agent.name,
      adapterType: agent.adapterType, actionVersion: 1, expectedConfigurationRevision: agentConfigurationRevision(agent),
      approverUserId: userId, createdByAgentId: agentId }).returning();
    return { companyId, agentId, userId, otherUserId, approval, service: agentProxyApprovalService(db) };
  }

  it("creates a durable request from the current assigned run without mutating its target", async () => {
    const f = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      scopeKind: "issue", issueId: f.approval.issueId, status: "running" }).returning();
    await db.update(issues).set({ assigneeAgentId: f.agentId, checkoutRunId: run.id }).where(eq(issues.id, f.approval.issueId));
    const before = await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0]);
    const created = await f.service.create({ companyId: f.companyId, issueId: f.approval.issueId,
      agentId: f.agentId, createdByAgentId: f.agentId, runId: run.id });
    expect(created.status).toBe("pending");
    expect(created.canApprove).toBe(true);
    expect(await db.select({ id: cliAuthChallenges.id }).from(cliAuthChallenges)
      .where(eq(cliAuthChallenges.requestedCompanyId, f.companyId))).toHaveLength(0);
    expect((await f.service.describe(created.id, { agentId: f.agentId, companyId: f.companyId })).status).toBe("pending");
    expect(await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0])).toEqual(before);
    expect(JSON.stringify(created)).not.toContain("NO_PROXY");
    await expect(f.service.create({ companyId: f.companyId, issueId: f.approval.issueId,
      agentId: f.agentId, createdByAgentId: f.agentId, runId: randomUUID() })).rejects.toThrow("Current assigned task run required");
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user",
      principalId: f.otherUserId, status: "active", membershipRole: "viewer" });
    await expect(f.service.create({ companyId: f.companyId, issueId: f.approval.issueId,
      agentId: f.agentId, approverUserId: f.otherUserId, createdByAgentId: f.agentId,
      runId: run.id })).rejects.toThrow("Choose one active Board member");
    await db.update(agents).set({ name: "Different agent" }).where(eq(agents.id, f.agentId));
    await expect(f.service.create({ companyId: f.companyId, issueId: f.approval.issueId,
      agentId: f.agentId, createdByAgentId: f.agentId, runId: run.id })).rejects.toThrow("Approval scope not found");
  });

  it("opens the same real endpoint after eleven minutes and rejects an expired session", async () => {
    const f = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      scopeKind: "issue", issueId: f.approval.issueId, status: "running" }).returning();
    await db.update(issues).set({ assigneeAgentId: f.agentId, checkoutRunId: run.id }).where(eq(issues.id, f.approval.issueId));
    const created = await f.service.create({ companyId: f.companyId, issueId: f.approval.issueId,
      agentId: f.agentId, createdByAgentId: f.agentId, runId: run.id });
    const path = `/api/agent-proxy-approvals/${created.id}`;
    const before = await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0]);
    const app = express();
    app.use((req, _res, next) => {
      req.actor = req.get("x-test-session") === "active"
        ? { type: "board", source: "session", userId: f.userId } as typeof req.actor
        : { type: "none" } as typeof req.actor;
      next();
    });
    app.use("/api", agentProxyApprovalRoutes(db));
    app.use(errorHandler);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(Date.now() + 11 * 60_000));
      await request(app).get(path).expect(401);
      const opened = await request(app).get(path).set("x-test-session", "active").expect(200);
      expect(opened.body).toMatchObject({ id: created.id, status: "pending", canApprove: true });
      expect(await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0])).toEqual(before);
      expect(await db.select({ id: cliAuthChallenges.id }).from(cliAuthChallenges)
        .where(eq(cliAuthChallenges.requestedCompanyId, f.companyId))).toHaveLength(0);
      await request(app).post(`${path}/approve`).send({}).expect(401);
      expect(await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0])).toEqual(before);
      const click = await request(app).post(`${path}/approve`).set("x-test-session", "active").send({}).expect(200);
      expect(click.body).toMatchObject({ status: "approved", canApprove: false });
      expect(JSON.stringify(click.body)).not.toContain("127.0.0.1");
      const after = await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0]);
      expect(after.adapterConfig).toEqual({ ...before.adapterConfig, env: { ...(before.adapterConfig as { env: object }).env,
        HTTP_PROXY: { type: "plain", value: "http://127.0.0.1:31337" },
        HTTPS_PROXY: { type: "plain", value: "http://127.0.0.1:31337" },
        http_proxy: { type: "plain", value: "http://127.0.0.1:31337" },
        https_proxy: { type: "plain", value: "http://127.0.0.1:31337" },
      } });
      await request(app).post(`${path}/approve`).set("x-test-session", "active").send({}).expect(200);
      expect(await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0])).toEqual(after);
    } finally { vi.useRealTimers(); }
  });

  it("keeps the same link actionable after eleven minutes; applies once on an authorized click", async () => {
    const f = await fixture();
    const before = await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(Date.now() + 11 * 60_000));
      expect((await f.service.describe(f.approval.id, { userId: f.userId })).canApprove).toBe(true);
      expect(await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0])).toEqual(before);
      await expect(f.service.describe(f.approval.id, { userId: f.otherUserId })).rejects.toThrow();
      await expect(f.service.describe(f.approval.id, { agentId: randomUUID(), companyId: f.companyId })).rejects.toThrow("Approval not found");
      const approved = await f.service.approve(f.approval.id, f.userId);
      expect(approved.status).toBe("approved");
      const after = await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0]);
      expect(after.adapterConfig).toEqual({ ...before.adapterConfig, env: { ...(before.adapterConfig as { env: object }).env,
        HTTP_PROXY: { type: "plain", value: "http://127.0.0.1:31337" },
        HTTPS_PROXY: { type: "plain", value: "http://127.0.0.1:31337" },
        http_proxy: { type: "plain", value: "http://127.0.0.1:31337" },
        https_proxy: { type: "plain", value: "http://127.0.0.1:31337" },
      } });
      expect((await f.service.approve(f.approval.id, f.userId)).status).toBe("approved");
      expect(await db.select().from(agents).where(eq(agents.id, f.agentId)).then(rows => rows[0])).toEqual(after);
      expect((await f.service.describe(f.approval.id, { userId: f.userId })).canApprove).toBe(false);
      expect(JSON.stringify(approved)).not.toContain("NO_PROXY");
      expect(JSON.stringify(approved)).not.toContain("127.0.0.1");
      const audit = await db.select({ action: activityLog.action, details: activityLog.details }).from(activityLog)
        .where(eq(activityLog.entityId, f.approval.id));
      expect(audit.map(row => row.action)).toContain("agent.proxy_approval_approved");
      expect(JSON.stringify(audit)).not.toContain("127.0.0.1");
    } finally { vi.useRealTimers(); }
  });

  it("serializes two approval clicks into one configuration revision", async () => {
    const f = await fixture();
    const [first, second] = await Promise.all([
      f.service.approve(f.approval.id, f.userId),
      f.service.approve(f.approval.id, f.userId),
    ]);
    expect(first.status).toBe("approved");
    expect(second.status).toBe("approved");
    const revisions = await db.select({ id: agentConfigRevisions.id }).from(agentConfigRevisions)
      .where(eq(agentConfigRevisions.agentId, f.agentId));
    expect(revisions).toHaveLength(1);
  });

  it("rejects a stale revision and supports revocation without applying any change", async () => {
    const stale = await fixture();
    await db.update(agents).set({ title: "Changed" }).where(eq(agents.id, stale.agentId));
    expect((await stale.service.describe(stale.approval.id, { userId: stale.userId })).canApprove).toBe(false);
    await expect(stale.service.approve(stale.approval.id, stale.userId)).rejects.toThrow("revision changed");
    const revoked = await fixture();
    const before = await db.select().from(agents).where(eq(agents.id, revoked.agentId)).then(rows => rows[0]);
    expect((await revoked.service.revoke(revoked.approval.id, { agentId: revoked.agentId, companyId: revoked.companyId })).status).toBe("revoked");
    await expect(revoked.service.approve(revoked.approval.id, revoked.userId)).rejects.toThrow("no longer pending");
    expect(await db.select().from(agents).where(eq(agents.id, revoked.agentId)).then(rows => rows[0])).toEqual(before);
  });
});
