import type { Db } from "@paperclipai/db";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { vi } from "vitest";
import type { CurrentUserRedactionOptions } from "../../log-redaction.js";
import { createHeartbeatRunState } from "./run-state.js";
import { createHeartbeatRunPreparation } from "./run-preparation.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "./run-lifecycle.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));

function callbacks(db: Db) {
  const state = createHeartbeatRunState(db);
  return {
    ...state,
    ...createHeartbeatRunPreparation(db),
    issuesSvc: { addComment: vi.fn(), listReviewAttention: vi.fn() },
    recovery: { escalateStrandedAssignedIssue: vi.fn() },
    companySkills: { completeTestRunForIssue: vi.fn() },
    budgets: { getInvocationBlock: vi.fn(async () => null) },
    treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
    enqueueWakeup: vi.fn(),
    getCurrentUserRedactionOptions: vi.fn(async (): Promise<CurrentUserRedactionOptions> => ({})),
    getAgentInvokability: vi.fn(async () => ({ invokable: true })),
    emitTerminalAgentTaskRun: vi.fn(),
    budgetHooks: {},
  } as unknown as HeartbeatLifecycleDependencies;
}
import { repairWakesOfTerminalRuns } from "./terminal-run-wake-settlement.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping terminal wake settlement tests: ${support.reason}`);

describe.skipIf(!support.supported)("wake rows of terminal runs", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-terminal-wake-settlement");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function fixture(wakeStatus: string, runStatus = "running") {
    const suffix = Math.random().toString(36).slice(2, 8).toUpperCase();
    const [company] = await db.insert(companies).values({ name: `Co ${suffix}`, issuePrefix: `T${suffix}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "A", role: "engineer", status: "idle", adapterType: "process", adapterConfig: {} }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: company.id, agentId: agent.id, source: "timer", status: wakeStatus, claimedAt: new Date() }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: runStatus, invocationSource: "timer", wakeupRequestId: wake.id, startedAt: new Date() }).returning();
    await db.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
    return { company, agent, wake, run };
  }
  const wakeOf = async (id: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0]!;

  it("settles the wake when the central setter terminalizes the run", async () => {
    const { run, wake } = await fixture("claimed");
    const lifecycle = createHeartbeatLifecycle(db, callbacks(db));
    await lifecycle.setRunStatus(run.id, "failed", { finishedAt: new Date(), error: "boom" });
    expect((await wakeOf(wake.id)).status).toBe("failed");
    expect((await wakeOf(wake.id)).finishedAt).not.toBeNull();
  });

  it("repairs old claimed/queued rows of terminal runs and leaves live ones alone", async () => {
    const dead = await fixture("claimed", "succeeded");
    const queued = await fixture("queued", "cancelled");
    const live = await fixture("claimed", "running");
    const first = await repairWakesOfTerminalRuns(db);
    expect(first).toBeGreaterThanOrEqual(2);
    expect((await wakeOf(dead.wake.id)).status).toBe("completed");
    expect((await wakeOf(queued.wake.id)).status).toBe("skipped");
    expect((await wakeOf(live.wake.id)).status).toBe("claimed");
    expect(await repairWakesOfTerminalRuns(db)).toBe(0);
  });
});
