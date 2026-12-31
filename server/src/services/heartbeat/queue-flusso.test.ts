import type { Db } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { issueRecoveryActions } from "@paperclipai/db";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createHeartbeatQueue } from "./queue.js";
import { queueCallbacks } from "../../__tests__/helpers/queue-callbacks.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping queue flow tests: ${support.reason}`);

describe.skipIf(!support.supported)("queue: work never stops", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-queue-flusso");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function company() {
    const suffix = Math.random().toString(36).slice(2, 8).toUpperCase();
    const [co] = await db.insert(companies).values({ name: `Co ${suffix}`, issuePrefix: `Q${suffix}`, defaultResponsibleUserId: "u1" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: co.id, name: "A", role: "engineer", status: "idle", adapterType: "process", adapterConfig: {} }).returning();
    return { co, agent };
  }

  describe("Q1 wake rows of terminal runs", () => {
    it("the periodic queue sweep settles a claimed wake whose run is terminal", async () => {
      const { co, agent } = await company();
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId: co.id, agentId: agent.id, source: "timer", status: "claimed", claimedAt: new Date() }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId: co.id, agentId: agent.id, status: "failed", invocationSource: "timer", wakeupRequestId: wake.id, finishedAt: new Date() }).returning();
      await db.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
      await createHeartbeatQueue(db, queueCallbacks(db)).resumeQueuedRuns();
      const [after] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
      expect(after.status).toBe("failed");
    });
  });

  describe("Q2 wakes deferred behind an environment lease", () => {
    it("the periodic sweep promotes them once no execution owner is left", async () => {
      const { co, agent } = await company();
      const [issue] = await db.insert(issues).values({ companyId: co.id, title: "T", status: "todo", assigneeAgentId: agent.id }).returning();
      const [oldRun] = await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId: co.id, agentId: agent.id, invocationSource: "timer", status: "succeeded", contextSnapshot: { issueId: issue.id } }).returning();
      await db.insert(agentWakeupRequests).values({ companyId: co.id, agentId: agent.id, source: "timer", reason: "heartbeat_timer", status: "deferred_issue_execution",
        payload: { issueId: issue.id, executionWait: { blockerCause: "execution_owner_active" } } });
      const deps = queueCallbacks(db);
      await createHeartbeatQueue(db, deps).resumeQueuedRuns();
      expect(deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(expect.objectContaining({ id: oldRun.id }), expect.anything());
    });
  });

  describe("Q3 timer redirect", () => {
    it("skips a held issue (deferred wake) and picks the next candidate", async () => {
      const { co, agent } = await company();
      const [first] = await db.insert(issues).values({ companyId: co.id, title: "first", status: "todo", assigneeAgentId: agent.id, createdAt: new Date(Date.now() - 60_000) }).returning();
      const [second] = await db.insert(issues).values({ companyId: co.id, title: "second", status: "todo", assigneeAgentId: agent.id }).returning();
      await db.insert(agentWakeupRequests).values({ companyId: co.id, agentId: agent.id, source: "on_demand", status: "deferred_issue_execution", payload: { issueId: first.id } });
      const queue = createHeartbeatQueue(db, queueCallbacks(db));
      const [agentRow] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect((await queue.firstActionableAssignedIssue(agentRow))?.id).toBe(second.id);
    });

    it("skips an issue held by an execution blocker", async () => {
      const { co, agent } = await company();
      const [first] = await db.insert(issues).values({ companyId: co.id, title: "first", status: "todo", assigneeAgentId: agent.id, createdAt: new Date(Date.now() - 60_000) }).returning();
      const [second] = await db.insert(issues).values({ companyId: co.id, title: "second", status: "todo", assigneeAgentId: agent.id }).returning();
      await db.insert(issueRecoveryActions).values({ companyId: co.id, sourceIssueId: first.id, kind: "execution_reconciliation", status: "active", cause: "uncertain_provider_action", fingerprint: `fp-${first.id}`, nextAction: "inspect", evidence: {} });
      const queue = createHeartbeatQueue(db, queueCallbacks(db));
      const [agentRow] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect((await queue.firstActionableAssignedIssue(agentRow))?.id).toBe(second.id);
    });

    it("still returns the only candidate when nothing is held", async () => {
      const { co, agent } = await company();
      const [only] = await db.insert(issues).values({ companyId: co.id, title: "only", status: "todo", assigneeAgentId: agent.id }).returning();
      const queue = createHeartbeatQueue(db, queueCallbacks(db));
      const [agentRow] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect((await queue.firstActionableAssignedIssue(agentRow))?.id).toBe(only.id);
    });
  });

  describe("Q4 per-agent queue", () => {
    async function saturatedAgent(queuedCount: number, issueStatus = "todo") {
      const { co, agent } = await company();
      await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1, wakeOnDemand: true } } }).where(eq(agents.id, agent.id));
      const [agentRow] = await db.select().from(agents).where(eq(agents.id, agent.id));
      const [busyIssue] = await db.insert(issues).values({ companyId: co.id, title: "busy", status: "in_progress", assigneeAgentId: agent.id }).returning();
      await db.insert(heartbeatRuns).values({ companyId: co.id, agentId: agent.id, status: "running", invocationSource: "timer", startedAt: new Date(), contextSnapshot: { issueId: busyIssue.id } });
      const queued = [];
      for (let i = 0; i < queuedCount; i += 1) {
        const [issue] = await db.insert(issues).values({ companyId: co.id, title: `q${i}`, status: issueStatus, assigneeAgentId: agent.id }).returning();
        const [wake] = await db.insert(agentWakeupRequests).values({ companyId: co.id, agentId: agent.id, source: "timer", status: "queued" }).returning();
        const [run] = await db.insert(heartbeatRuns).values({ companyId: co.id, agentId: agent.id, status: "queued", invocationSource: "timer", wakeupRequestId: wake.id, contextSnapshot: { issueId: issue.id } }).returning();
        await db.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
        queued.push({ run, issue, wake });
      }
      return { co, agent: agentRow, queued };
    }

    it("(b) cancels queued runs of a done issue even while the agent has no free slot", async () => {
      const { agent, queued } = await saturatedAgent(2, "done");
      const deps = queueCallbacks(db);
      deps.getAgent.mockResolvedValue(agent);
      await createHeartbeatQueue(db, deps).startNextQueuedRunForAgent(agent.id);
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agent.id));
      for (const { run } of queued) expect(rows.find((r) => r.id === run.id)?.status).toBe("cancelled");
      expect(rows.filter((r) => r.status === "running")).toHaveLength(1);
    });

    it("(b) defers queued runs whose issue has unresolved blockers without taking the slot", async () => {
      const { agent, queued } = await saturatedAgent(2, "todo");
      const deps = queueCallbacks(db);
      deps.getAgent.mockResolvedValue(agent);
      deps.issuesSvc.listDependencyReadiness.mockResolvedValue(new Map(queued.map(({ issue }) => [issue.id, { isDependencyReady: false, unresolvedBlockerCount: 1, unresolvedBlockerIssueIds: [randomUUID()] }])) as never);
      await createHeartbeatQueue(db, deps).startNextQueuedRunForAgent(agent.id);
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agent.id));
      for (const { run } of queued) expect(rows.find((r) => r.id === run.id)).toMatchObject({ status: "cancelled", errorCode: "issue_dependencies_blocked" });
    });

    it("(c) never raises the cap of a non-cloud adapter (pinned bindings, local engine seats)", async () => {
      const { agent } = await saturatedAgent(12, "todo");
      const deps = queueCallbacks(db);
      deps.getAgent.mockResolvedValue(agent);
      await createHeartbeatQueue(db, deps).startNextQueuedRunForAgent(agent.id);
      const running = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, agent.id), eq(heartbeatRuns.status, "running")));
      expect(running.length).toBeLessThanOrEqual(1);
    });

    it("(c) lets a backlogged agent run up to 3 concurrent runs while the instance is idle", async () => {
      const { agent } = await saturatedAgent(12, "todo");
      const deps = queueCallbacks(db);
      deps.getAgent.mockResolvedValue({ ...agent, adapterType: "claude_local" });
      await createHeartbeatQueue(db, deps).startNextQueuedRunForAgent(agent.id);
      const running = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, agent.id), eq(heartbeatRuns.status, "running")));
      expect(running.length).toBeGreaterThan(1);
      expect(running.length).toBeLessThanOrEqual(3);
    });
  });
});
