import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  costEvents,
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companySkills,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { runningProcesses } from "../adapters/index.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Wake transaction pool test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres wake transaction pool tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat wake admission with a single pooled connection", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-wake-tx-pool-");
    // A pool of one connection makes any await inside db.transaction() that
    // reaches for the global db (instead of tx) wait forever for a connection
    // the transaction itself holds: the production lockup, made deterministic.
    db = createDb(tempDb.connectionString, { maxConnections: 1 });
    heartbeat = heartbeatService(db);
  }, 90_000);

  afterEach(async () => {
    runningProcesses.clear();
    // The queued run starts in the background: let it settle before the next case or teardown.
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seed(withIssue: boolean, issueResponsibleUserId: string | null = "responsible-user") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    if (withIssue) {
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Pool one mission",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: issueResponsibleUserId,
      });
    }
    return { companyId, agentId, issueId };
  }

  async function withDeadline<T>(label: string, work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}: wake admission did not return (pool deadlock)`)), 8_000);
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  it("queues an issue wake without needing a second connection inside the issue transaction", async () => {
    const { agentId, issueId } = await seed(true);
    const run = await withDeadline("issue wake", heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      requestedByActorType: "system",
      requestedByActorId: "test",
    }));
    expect(run).not.toBeNull();
    expect(run?.responsibleUserId).toBe("responsible-user");
  }, 20_000);

  it("queues a company-scoped wake without needing a second connection inside the agent transaction", async () => {
    // No user actor and no issue: the responsible user falls back to the
    // company default, which is read through the shared pool.
    const { agentId } = await seed(false);
    const run = await withDeadline("agent wake", heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "system",
      reason: "company_default_test",
      requestedByActorType: "system",
      requestedByActorId: "test",
    }));
    expect(run).not.toBeNull();
    expect(run?.responsibleUserId).toBe("responsible-user");
    expect((run?.contextSnapshot as Record<string, unknown>).executionIdentityCause).toBe("company_default");
  }, 20_000);

  it("checks the prior session workspace of an isolated-workspace issue wake outside the transaction", async () => {
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    try {
      const { agentId, issueId } = await seed(true);
      const run = await withDeadline("isolated issue wake", heartbeat.wakeup(agentId, {
        source: "assignment",
        triggerDetail: "system",
        // issue_assigned resets the task session and returns before any read:
        // a continuation wake is the one that looks the prior session up.
        reason: "issue_continuation_needed",
        payload: { issueId },
        contextSnapshot: { issueId, wakeReason: "issue_continuation_needed", taskKey: issueId },
        requestedByActorType: "system",
        requestedByActorId: "test",
      }));
      expect(run).not.toBeNull();
      expect(run?.responsibleUserId).toBe("responsible-user");
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    }
  }, 20_000);

  it("does not write executionIdentityCause into a deferred wake snapshot", async () => {
    // The issue has no responsible user, so the company default is used and the
    // seed resolver marks the cause. That mark belongs to the run row only.
    const { agentId, issueId } = await seed(true, null);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await gate;
      return {
        exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "held", provider: "test", model: "test-model",
      };
    });
    try {
      const first = await withDeadline("first wake", heartbeat.wakeup(agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId },
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
        requestedByActorType: "system",
        requestedByActorId: "test",
      }));
      expect(first).not.toBeNull();
      expect((first?.contextSnapshot as Record<string, unknown>).executionIdentityCause).toBe("company_default");

      // The second wake defers only once the first run holds the issue execution lock.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [row] = await db.select({ executionRunId: issues.executionRunId }).from(issues).where(eq(issues.id, issueId));
        if (row?.executionRunId) break;
        if (Date.now() > deadline) throw new Error("first run never took the issue execution lock");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      // A different agent asking for the same issue is parked behind the active run.
      const { companyId } = (await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, agentId)))[0]!;
      const otherAgentId = randomUUID();
      await db.insert(agents).values({
        id: otherAgentId,
        companyId,
        name: "ReviewerAgent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      });
      await withDeadline("second wake", heartbeat.wakeup(otherAgentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_continuation_needed",
        payload: { issueId },
        contextSnapshot: { issueId, wakeReason: "issue_continuation_needed" },
        requestedByActorType: "system",
        requestedByActorId: "test",
      }));

      const wakes = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyId));
      const stored = wakes.filter((wake) => wake.status === "deferred_issue_execution");
      expect(stored.length).toBe(1);
      for (const wake of stored) {
        const payload = (wake.payload ?? {}) as Record<string, unknown>;
        const wakeContext = (payload._paperclipWakeContext ?? {}) as Record<string, unknown>;
        expect(wakeContext).not.toHaveProperty("executionIdentityCause");
        expect(payload).not.toHaveProperty("executionIdentityCause");
      }
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
      expect(runs).toHaveLength(1);
    } finally {
      // Drop the parked wake so releasing the first run does not promote it.
      await db
        .update(agentWakeupRequests)
        .set({ status: "cancelled" })
        .where(eq(agentWakeupRequests.status, "deferred_issue_execution"));
      release();
    }
  }, 30_000);
});
