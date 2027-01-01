import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { createAgentLifecycle, configureAgentLifecycle } from "../../../services/agent-lifecycle.js";
import { createLifecycleDriver } from "../../../services/agent-lifecycle-driver.js";
import { agentExecutionStopBlocker, agentExecutionsHaveStopped } from "../../../services/agent-execution-stop.js";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "../../../services/native-local-process-stop.js";
import { STALE_CONTINUATION_CANCELLED_EVENT_MESSAGE, STALE_CONTINUATION_ERROR_CODE } from "../../../services/stale-continuation-stop.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("stale continuation cancelled before dispatch stop proof", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external); }
    else { database = await startEmbeddedPostgresTestDatabase("paperclip-stale-continuation-stop-"); db = createDb(database.connectionString); }
  }, 90_000);
  afterAll(async () => { if (external) await closeRegisteredClients(external); else await database?.cleanup(); });

  /** The legacy `claude_local` row from #17718: system-cancelled, no process
   * identity, no acknowledged cancellation, on a conversation adapter. */
  async function fixture(executionStage = "settled", { receipt = true } = {}) {
    const id = randomUUID();
    const [company] = await db.insert(companies).values({ name: "Stale continuation", issuePrefix: `S${id.slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Claude agent",
      adapterType: "claude_local", status: "idle", lifecycleState: "ready" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id,
      status: "cancelled", invocationSource: "on_demand", errorCode: STALE_CONTINUATION_ERROR_CODE,
      error: STALE_CONTINUATION_ERROR_CODE, runtimeMode: "legacy", executionStage,
      // Recent on purpose: past ten minutes a cancelled run without a process counts as stopped (AGE-4973).
      startedAt: new Date(Date.now() - 2_000), finishedAt: new Date(Date.now() - 1_000),
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      resultJson: { cancellation: { source: "control_plane", expected: true, initiator: { type: "system" },
        reason: STALE_CONTINUATION_ERROR_CODE, recordedAt: "2000-01-01T00:00:01Z" } },
    }).returning();
    if (receipt) await event(run, 1, { eventType: "lifecycle", stream: "system", level: "info",
      message: STALE_CONTINUATION_CANCELLED_EVENT_MESSAGE });
    return { agent, run };
  }

  function event(run: typeof heartbeatRuns.$inferSelect, seq: number, values: Partial<typeof heartbeatRunEvents.$inferInsert>) {
    return db.insert(heartbeatRunEvents).values({ companyId: run.companyId, agentId: run.agentId, runId: run.id,
      seq, eventType: "lifecycle", ...values });
  }

  it.each(["settled", "preparing"])("lets a pause finish past a stale continuation cancelled before dispatch at %s", async stage => {
    const { agent, run } = await fixture(stage);
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBeNull();
    const work = configureAgentLifecycle(db, {
      requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never).runHost,
    });
    try {
      await createAgentLifecycle(db).pauseAgent(agent.id);
      await work.process(agent.id);
      const [paused] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(paused).toMatchObject({ status: "paused", lifecycleState: "paused" });
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0].status).toBe("cancelled");
    } finally { await work.stop(); }
  });

  it("keeps a run blocked when adapter.invoke was recorded without a PID", async () => {
    const { agent, run } = await fixture();
    await event(run, 2, { eventType: "adapter.invoke", stream: "system", message: "adapter invocation",
      payload: { adapterType: "claude_local" } });
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("legacy_stop_unproven");
  });

  it.each([PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED, "session.started", "provider.event", "tool.execution.started", "source_event"])(
    "keeps a run blocked when a %s event was recorded", async eventType => {
      const { agent, run } = await fixture();
      await event(run, 2, { eventType, ...(eventType === "source_event" ? { sourceEventId: "provider-event" } : {}) });
      expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
    },
  );

  it("keeps the historical preparing shape blocked without the pre-dispatch receipt", async () => {
    // A system cancellation, a start timestamp and a stage do not show that
    // the provider never started.
    const { agent } = await fixture("preparing", { receipt: false });
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("legacy_stop_unproven");
  });

  it("does not accept the receipt message from a provider event", async () => {
    const { agent, run } = await fixture("settled", { receipt: false });
    await event(run, 1, { stream: "system", message: STALE_CONTINUATION_CANCELLED_EVENT_MESSAGE, sourceEventId: "provider-event" });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it.each([
    { errorCode: "cancelled" }, { errorCode: null }, { executionStage: "dispatching" }, { executionStage: null },
    { runtimeMode: "native" }, { runtimeModeResolvedAt: new Date("2000-01-01T00:00:00Z") },
    { processStartedAt: new Date("2000-01-01T00:00:00Z") }, { finishedAt: null },
    { nativeSessionId: randomUUID() }, { sessionIdAfter: "provider-session" },
    { controllerLeaseExpiresAt: new Date("2099-01-01T00:00:00Z") },
    { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, nativeExecutionInput: {} } },
    { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, remoteWorkspace: {} } },
    { resultJson: { workspaceRestoreFailure: "restore_lock_timeout" } },
    { resultJson: { workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" } } },
  ])("keeps blocking when the run contradicts the receipt: %j", async patch => {
    const { agent, run } = await fixture();
    await db.update(heartbeatRuns).set(patch).where(eq(heartbeatRuns.id, run.id));
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("keeps blocking while an environment lease is unreleased", async () => {
    const { agent, run } = await fixture();
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id, provider: "local", status: "active" });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  });

  it("keeps blocking when a native coordinator exists", async () => {
    const { agent, run } = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: run.companyId, title: "Native ownership" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue.id }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ companyId: run.companyId, runId: run.id, issueId: issue.id,
      phase: "observed" });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
    expect(await agentExecutionStopBlocker(db, [agent.id])).not.toBeNull();
  });
});
