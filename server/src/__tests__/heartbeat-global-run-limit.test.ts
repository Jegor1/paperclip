import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import {
  acquireGlobalRunAdmission,
  countGlobalRunningRuns,
  readGlobalRunLimit,
} from "../services/heartbeat/global-run-admission.ts";
import { claimQueuedNativeReviewRun } from "../services/native-runtime/native-review-dispatch.ts";

// Each execution parks until the test releases it, so claimed runs stay
// "running" and occupy a global slot.
const gates = vi.hoisted(() => new Map<string, () => void>());
const parking = vi.hoisted(() => ({ enabled: true }));
const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (ctx: { runId: string }) => {
    if (parking.enabled) await new Promise<void>((resolve) => gates.set(ctx.runId, resolve));
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Global run limit test run.",
      provider: "test",
      model: "test-model",
    };
  }),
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
    `Skipping embedded Postgres global run limit tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const redact = (id: string) => `${id.slice(0, 8)}…`;

function report(event: string, data: Record<string, unknown>) {
  console.log(`[AGE-6398] ${new Date().toISOString()} ${event} ${JSON.stringify(data)}`);
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("condition not reached in time");
}

describeEmbeddedPostgres("heartbeat global run limit (AGE-6398)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-global-run-limit-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);

  afterEach(async () => {
    // Runs promoted while draining must not park again.
    parking.enabled = false;
    for (const release of gates.values()) release();
    gates.clear();
    await heartbeat.drainActiveRunExecutions();
    parking.enabled = true;
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
    await db.delete(instanceSettings);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function setGlobalLimit(limit: number) {
    await db
      .insert(instanceSettings)
      .values({ singletonKey: "default", general: { maxGlobalRunningRuns: limit } })
      .onConflictDoUpdate({
        target: instanceSettings.singletonKey,
        set: { general: { maxGlobalRunningRuns: limit }, updatedAt: new Date() },
      });
  }

  async function insertAgentWithQueuedRun(index: number, createdAt: Date) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Global Limit Co ${index}`,
      status: "active",
      issuePrefix: `G${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Global Limit Agent ${index}`,
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      runId,
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      payload: { manualUserWake: true },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      createdAt,
    });
    return { companyId, agentId, runId };
  }

  async function seedAgents(count: number) {
    const base = Date.now() - 60_000;
    const seeded = [];
    for (let index = 0; index < count; index += 1) {
      seeded.push(await insertAgentWithQueuedRun(index, new Date(base + index * 1000)));
    }
    return seeded;
  }

  async function statusCounts() {
    const rows = await db
      .select({ status: heartbeatRuns.status, count: sql<number>`count(*)::int` })
      .from(heartbeatRuns)
      .groupBy(heartbeatRuns.status);
    return Object.fromEntries(rows.map((row) => [row.status, Number(row.count)])) as Record<string, number>;
  }

  async function runStatus(runId: string) {
    const [row] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    return row?.status ?? null;
  }

  it("reads the default limit of 12 when nothing is configured", async () => {
    expect(await readGlobalRunLimit(db)).toBe(12);
    await setGlobalLimit(5);
    expect(await readGlobalRunLimit(db)).toBe(5);
    // Out-of-range stored values never widen the cap.
    await setGlobalLimit(500);
    expect(await readGlobalRunLimit(db)).toBe(12);
  });

  it("holds 17 agents at 12 running and 5 queued, then promotes exactly one per released slot", async () => {
    await setGlobalLimit(12);
    const seeded = await seedAgents(17);
    report("seeded", { agents: seeded.length, limit: 12 });

    await heartbeat.resumeQueuedRuns();
    await waitFor(async () => gates.size === 12);
    const saturated = await statusCounts();
    report("saturated", { running: saturated.running ?? 0, queued: saturated.queued ?? 0, executing: gates.size });
    expect(saturated.running).toBe(12);
    expect(saturated.queued).toBe(5);
    // Global order: the 12 oldest queued heads were admitted.
    for (const { runId } of seeded.slice(0, 12)) expect(await runStatus(runId)).toBe("running");
    for (const { runId } of seeded.slice(12)) expect(await runStatus(runId)).toBe("queued");

    // A second promotion pass with no free slot admits nothing.
    await heartbeat.resumeQueuedRuns();
    expect((await statusCounts()).running).toBe(12);

    const released = seeded[0]!.runId;
    report("release", { runId: redact(released) });
    gates.get(released)!();
    await waitFor(async () => (await runStatus(released)) === "succeeded" && gates.size === 13);
    // Give any spurious second promotion time to show up.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const after = await statusCounts();
    report("after_release", {
      running: after.running ?? 0,
      queued: after.queued ?? 0,
      succeeded: after.succeeded ?? 0,
      promoted: redact(seeded[12]!.runId),
    });
    expect(after.running).toBe(12);
    expect(after.queued).toBe(4);
    expect(after.succeeded).toBe(1);
    expect(await runStatus(seeded[12]!.runId)).toBe("running");
    for (const { runId } of seeded.slice(13)) expect(await runStatus(runId)).toBe("queued");
  }, 60_000);

  it("reaches an eligible agent behind a backlog of more than 1,000 runs of a saturated agent", async () => {
    await setGlobalLimit(5);
    const base = Date.now() - 120_000;
    const backlog = await insertAgentWithQueuedRun(0, new Date(base));
    const extraWakeups: (typeof agentWakeupRequests.$inferInsert)[] = [];
    const extraRuns: (typeof heartbeatRuns.$inferInsert)[] = [];
    for (let index = 1; index <= 1000; index += 1) {
      const runId = randomUUID();
      const wakeupRequestId = randomUUID();
      extraWakeups.push({
        id: wakeupRequestId,
        companyId: backlog.companyId,
        agentId: backlog.agentId,
        source: "on_demand",
        triggerDetail: "manual",
        status: "queued",
        runId,
        requestedByActorType: "user",
        requestedByActorId: "board-user",
        payload: { manualUserWake: true },
      });
      extraRuns.push({
        id: runId,
        companyId: backlog.companyId,
        agentId: backlog.agentId,
        invocationSource: "on_demand",
        triggerDetail: "manual",
        status: "queued",
        wakeupRequestId,
        createdAt: new Date(base + index),
      });
    }
    await db.insert(agentWakeupRequests).values(extraWakeups);
    await db.insert(heartbeatRuns).values(extraRuns);
    const eligible = await insertAgentWithQueuedRun(1, new Date(base + 60_000));

    await heartbeat.resumeQueuedRuns();
    await waitFor(async () => gates.size === 2);
    const counts = await statusCounts();
    report("backlog_over_1000", { running: counts.running ?? 0, queued: counts.queued ?? 0, limit: 5 });
    expect(await runStatus(backlog.runId)).toBe("running");
    expect(await runStatus(eligible.runId)).toBe("running");
    expect(counts.running).toBe(2);
    expect(counts.queued).toBe(1000);
    // Teardown drains executions; keep it from running the whole backlog.
    await db
      .update(heartbeatRuns)
      .set({ status: "cancelled" })
      .where(and(eq(heartbeatRuns.agentId, backlog.agentId), eq(heartbeatRuns.status, "queued")));
  }, 60_000);

  it("keeps the cap across two server instances sharing the database", async () => {
    await setGlobalLimit(4);
    await seedAgents(10);
    const otherDb = createDb(tempDb!.connectionString);
    const other = heartbeatService(otherDb);
    try {
      await Promise.all([heartbeat.resumeQueuedRuns(), other.resumeQueuedRuns(), heartbeat.resumeQueuedRuns()]);
      await waitFor(async () => gates.size === 4);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const counts = await statusCounts();
      report("two_instances", { running: counts.running ?? 0, queued: counts.queued ?? 0, limit: 4 });
      expect(counts.running).toBe(4);
      expect(counts.queued).toBe(6);
    } finally {
      parking.enabled = false;
      for (const release of gates.values()) release();
      await other.drainActiveRunExecutions();
    }
  }, 60_000);

  it("a restarted instance promotes the leftover queue only up to the cap", async () => {
    await setGlobalLimit(3);
    await seedAgents(5);
    await heartbeat.resumeQueuedRuns();
    await waitFor(async () => gates.size === 3);
    // A fresh service (new process after restart) sees 3 running and adds none.
    const restarted = heartbeatService(createDb(tempDb!.connectionString));
    await restarted.resumeQueuedRuns();
    const counts = await statusCounts();
    report("restart", { running: counts.running ?? 0, queued: counts.queued ?? 0, limit: 3 });
    expect(counts.running).toBe(3);
    expect(counts.queued).toBe(2);
    parking.enabled = false;
    for (const release of gates.values()) release();
    await restarted.drainActiveRunExecutions();
  }, 60_000);

  it("lowering the cap leaves running runs alone and refuses new admissions", async () => {
    await setGlobalLimit(4);
    const seeded = await seedAgents(6);
    await heartbeat.resumeQueuedRuns();
    await waitFor(async () => gates.size === 4);
    await setGlobalLimit(2);
    gates.get(seeded[0]!.runId)!();
    await waitFor(async () => (await runStatus(seeded[0]!.runId)) === "succeeded");
    await heartbeat.resumeQueuedRuns();
    const counts = await statusCounts();
    report("lowered_cap", { running: counts.running ?? 0, queued: counts.queued ?? 0, limit: 2 });
    expect(counts.running).toBe(3);
    expect(counts.queued).toBe(2);
  }, 60_000);

  it("admission waits on the shared lock and is released at commit", async () => {
    await setGlobalLimit(1);
    const started = Date.now();
    await db.transaction(async (tx) => {
      const admission = await acquireGlobalRunAdmission(tx as unknown as typeof db);
      expect(admission).toEqual({ admitted: true, limit: 1, running: 0 });
    });
    // A second transaction obtains the lock right away: nothing is held after commit.
    await db.transaction(async (tx) => {
      await acquireGlobalRunAdmission(tx as unknown as typeof db);
    });
    const [locks] = await db.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory'`) as unknown as Array<{ n: number }>;
    report("lock_after_commit", { advisoryLocks: Number(locks?.n ?? 0), elapsedMs: Date.now() - started });
    expect(Number(locks?.n ?? 0)).toBe(0);
  });

  it("refuses native review dispatch when the cap is full", async () => {
    await setGlobalLimit(1);
    const [{ companyId, agentId }] = await seedAgents(2);
    await heartbeat.resumeQueuedRuns();
    await waitFor(async () => gates.size === 1);
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Native review", status: "in_review", priority: "medium" });
    const runId = randomUUID();
    const contextSnapshot = {
      issueId,
      nativeReviewInteractionId: randomUUID(),
      nativeReviewDecisionId: randomUUID(),
    };
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
      status: "queued", contextSnapshot,
    });
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const claimed = await claimQueuedNativeReviewRun(db, {
      run: run!, agentNameKey: null, claimedAt: new Date(), claimValues: { status: "running" },
    });
    report("native_refused", { runId: redact(runId), running: await countGlobalRunningRuns(db), limit: 1 });
    expect(claimed).toBeNull();
    expect(await runStatus(runId)).toBe("queued");
  }, 60_000);
});
