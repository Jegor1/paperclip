import type { Db } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { issueRecoveryActions } from "@paperclipai/db";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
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
    const [co] = await db.insert(companies).values({ name: `Co ${suffix}`, issuePrefix: `Q${suffix}` }).returning();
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
});
