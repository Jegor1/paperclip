import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import {
  legacyExecutionNeedsReconciliationWithEvidence, recordShutdownInterruptionProof, terminalizeLegacyExecution,
} from "../services/legacy-execution-recovery.js";

// AGE-8749: runs stopped before the provider or by a clean graceful shutdown
// with settled actions are reconciled automatically. Any uncertain evidence
// keeps the no-replay hold.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("clean stop reconciliation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("clean-stop-reconciliation-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });

  type Kind = "disposition" | "dependency" | "shutdown";
  // The finalization row is owned by the run through (company, native_issue_id, run).
  async function insertCoordinatorFinalization(f: { companyId: string; issueId: string; runId: string }) {
    await db.update(heartbeatRuns).set({ nativeIssueId: f.issueId }).where(eq(heartbeatRuns.id, f.runId));
    await db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: f.issueId, runId: f.runId, phase: "observed" });
  }

  async function seed(kind: Kind, withHistoricalHold = false) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const runId = randomUUID(), actionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Clean stop", defaultResponsibleUserId: "board", issuePrefix: "C" + companyId.replaceAll("-", "") });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", adapterType: "process", status: "idle" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Continue work", status: "todo", assigneeAgentId: agentId });
    const finishedAt = new Date(Date.now() - 60_000);
    const values = kind === "disposition" ? {
      // Shape observed in production: the final dispatch gate cancelled the
      // run after preparation, before any adapter or provider was entered.
      status: "cancelled", errorCode: "legacy_disposition_repair_suppressed",
      error: "Disposition repair suppressed: recorded_disposition",
      startedAt: new Date(Date.now() - 120_000), runtimeModeResolvedAt: new Date(Date.now() - 110_000),
      controllerBootId: randomUUID(), executionStage: "settled",
      resultJson: { cancellation: { source: "unknown", expected: false, initiator: { type: "system" } } },
    } : kind === "dependency" ? {
      status: "cancelled", errorCode: "issue_dependencies_blocked",
      error: "Scheduled retry suppressed because issue dependencies are still blocked",
      resultJson: null,
    } : {
      status: "interrupted", errorCode: "server_shutdown_interrupted",
      error: "Interrupted by graceful server shutdown (SIGTERM)",
      startedAt: new Date(Date.now() - 120_000), runtimeModeResolvedAt: new Date(Date.now() - 110_000),
      processStartedAt: new Date(Date.now() - 100_000), sessionIdAfter: "session-1", lastOutputSeq: 12,
      resultJson: {
        executionRecovery: { kind: "interrupted", providerStopped: true, sessionPreserved: true, actionOutcomes: "settled" },
        executionCancellation: { state: "acknowledged", forced: false },
      },
    };
    const [run] = await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, issueId, runtimeMode: "legacy", finishedAt,
      contextSnapshot: { issueId, taskId: issueId }, ...values,
    }).returning();
    if (withHistoricalHold) await db.insert(issueRecoveryActions).values({
      id: actionId, companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: "legacy-execution:" + runId,
      status: "resolved", outcome: "blocked", ownerType: "board", returnOwnerAgentId: agentId,
      nextAction: "Automatic recovery stopped.",
      evidence: { runId, automaticRecovery: { policy: "preserve_without_replay_v1", replay: "blocked", actionOutcome: "unknown" } },
    });
    return { companyId, agentId, issueId, runId, actionId, run };
  }

  describe.each(["disposition", "dependency"] as const)("run cancelled before the provider: %s", kind => {
    it("does not create a recovery hold", async () => {
      const f = await seed(kind);
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.run)).toBe(false);
      await terminalizeLegacyExecution({ db, run: f.run, status: "cancelled", reconcileIfNeeded: true });
      expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, f.companyId))).toHaveLength(0);
    });

    it("releases a historical hold after release without deleting its audit row", async () => {
      const f = await seed(kind, true);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
      expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.actionId)))[0])
        .toMatchObject({ status: "resolved", outcome: "blocked", evidence: { automaticRecovery: { replay: "blocked" } } });
    });

    it.each(["process", "process_started", "output", "session", "native_session", "adapter_invoke", "provider_event",
      "tool_event", "source_event", "unreleased_lease", "failed_cleanup", "coordinator", "workspace", "wrong_issue", "error_code"])(
      "keeps the hold with %s evidence", async evidence => {
        const f = await seed(kind, true);
        const patch = evidence === "process" ? { processPid: 999999999 }
          : evidence === "process_started" ? { processStartedAt: new Date() }
          : evidence === "output" ? { lastOutputSeq: 3 }
          : evidence === "session" ? { sessionIdAfter: "resumed" }
          : evidence === "native_session" ? { nativeSessionId: randomUUID() }
          : evidence === "workspace" ? { resultJson: { workspaceRestoreFailure: "restore_unsafe_archive" } }
          : evidence === "wrong_issue" ? { contextSnapshot: { issueId: randomUUID() } }
          : evidence === "error_code" ? { errorCode: "cancelled" } : {};
        const run = Object.keys(patch).length
          ? (await db.update(heartbeatRuns).set(patch).where(eq(heartbeatRuns.id, f.runId)).returning())[0]
          : f.run;
        const eventType = { adapter_invoke: "adapter.invoke", provider_event: "provider.event",
          tool_event: "tool.execution.started", source_event: "lifecycle" }[evidence as string];
        if (eventType) await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId,
          runId: f.runId, seq: 1, eventType, stream: "system",
          ...(evidence === "source_event" ? { sourceEventId: randomUUID() } : {}) });
        if (evidence === "unreleased_lease") await db.insert(environmentLeases).values({ companyId: f.companyId,
          heartbeatRunId: f.runId, provider: "local", status: "active" });
        if (evidence === "failed_cleanup") await db.insert(environmentLeases).values({ companyId: f.companyId,
          heartbeatRunId: f.runId, provider: "local", status: "released", releasedAt: new Date(), cleanupStatus: "failed" });
        if (evidence === "coordinator") await insertCoordinatorFinalization(f);
        expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(true);
        expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.actionId });
      },
    );

    it("accepts a released local lease without cleanup failure", async () => {
      const f = await seed(kind, true);
      await db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.runId,
        provider: "local", status: "released", releasedAt: new Date() });
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.run)).toBe(false);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    });
  });

  describe("clean graceful shutdown with settled actions", () => {
    it("does not create a recovery hold and leaves the issue free for its retry", async () => {
      const f = await seed("shutdown");
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.run)).toBe(false);
      await terminalizeLegacyExecution({ db, run: f.run, status: "interrupted", reconcileIfNeeded: true });
      expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, f.companyId))).toHaveLength(0);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    });

    it.each(["unreleased_lease", "pending_cleanup", "failed_cleanup", "coordinator", "forced", "unsettled", "no_proof"])(
      "keeps the hold and does not authorize replay with %s", async evidence => {
        const f = await seed("shutdown");
        const resultJson = evidence === "forced"
          ? { ...f.run.resultJson, executionCancellation: { state: "acknowledged", forced: true } }
          : evidence === "unsettled"
          ? { ...f.run.resultJson, executionRecovery: { kind: "interrupted", providerStopped: true, sessionPreserved: true, actionOutcomes: "unknown" } }
          : evidence === "no_proof" ? {} : null;
        const run = resultJson
          ? (await db.update(heartbeatRuns).set({ resultJson }).where(eq(heartbeatRuns.id, f.runId)).returning())[0]
          : f.run;
        if (evidence === "unreleased_lease") await db.insert(environmentLeases).values({ companyId: f.companyId,
          heartbeatRunId: f.runId, provider: "local", status: "active" });
        if (evidence === "pending_cleanup") await db.insert(environmentLeases).values({ companyId: f.companyId,
          heartbeatRunId: f.runId, provider: "local", status: "pending_cleanup", releasedAt: new Date() });
        if (evidence === "failed_cleanup") await db.insert(environmentLeases).values({ companyId: f.companyId,
          heartbeatRunId: f.runId, provider: "local", status: "released", releasedAt: new Date(), cleanupStatus: "failed" });
        if (evidence === "coordinator") await insertCoordinatorFinalization(f);
        expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(true);
        await terminalizeLegacyExecution({ db, run, status: "interrupted", reconcileIfNeeded: true });
        const holds = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, f.companyId));
        expect(holds).toEqual([expect.objectContaining({ cause: "legacy_execution_requires_reconciliation",
          fingerprint: "legacy-execution:" + f.runId })]);
        expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: holds[0]!.id });
      },
    );
  });

  describe("recording the adapter proof after the shutdown status won", () => {
    const proof = {
      executionRecovery: { kind: "interrupted", providerStopped: true, sessionPreserved: true, actionOutcomes: "settled" } as const,
      resultJson: { executionCancellation: { state: "acknowledged", forced: false } },
    };

    async function interruptedWithoutProof() {
      const f = await seed("shutdown");
      const [run] = await db.update(heartbeatRuns).set({ resultJson: { stopReason: "cancelled" } })
        .where(eq(heartbeatRuns.id, f.runId)).returning();
      return { ...f, run: run! };
    }

    it("persists only the stop proof onto the interrupted run", async () => {
      const f = await interruptedWithoutProof();
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.run)).toBe(true);
      const recorded = await recordShutdownInterruptionProof(db, f.runId, proof);
      expect(recorded?.resultJson).toEqual({ stopReason: "cancelled", ...proof.resultJson,
        executionRecovery: proof.executionRecovery });
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, recorded!)).toBe(false);
    });

    it.each(["forced", "no_recovery", "unsettled", "not_interrupted", "other_interruption", "native"])(
      "records nothing for %s", async variant => {
        const f = await interruptedWithoutProof();
        if (variant === "not_interrupted") await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, f.runId));
        if (variant === "other_interruption") await db.update(heartbeatRuns).set({ errorCode: "process_lost" }).where(eq(heartbeatRuns.id, f.runId));
        if (variant === "native") await db.update(heartbeatRuns).set({ runtimeMode: "native" }).where(eq(heartbeatRuns.id, f.runId));
        const input = variant === "forced" ? { ...proof, resultJson: { executionCancellation: { state: "acknowledged", forced: true } } }
          : variant === "no_recovery" ? { resultJson: proof.resultJson }
          : variant === "unsettled" ? { ...proof, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } as const }
          : proof;
        expect(await recordShutdownInterruptionProof(db, f.runId, input)).toBeNull();
        expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0]!.resultJson)
          .toEqual({ stopReason: "cancelled" });
      },
    );
  });
});
