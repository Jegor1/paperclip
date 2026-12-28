import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, heartbeatRunEvents, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { reconcileAbandonedExecutionControl } from "../services/execution-control-reconciliation.js";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise((resolve) => child.on("exit", resolve));
  return pid;
}

describeDb("expired execution-control deadline with a local run (AGE-11875 H4)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stop-verified-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueRecoveryActions);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed(processPid: number) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const prefix = `SV${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Stop Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "running" as never,
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "automation", status: "running",
      contextSnapshot: { issueId }, startedAt: new Date(Date.now() - 600_000), processPid,
      executionControlDeadlineAt: new Date(Date.now() - 1000) } as never);
    await db.insert(issues).values({ id: issueId, companyId, title: "Lavoro", status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, checkoutRunId: runId, executionRunId: runId, issueNumber: 1, identifier: `${prefix}-1` } as never);
    return { companyId, agentId, issueId, runId };
  }

  it("verifies the dead provider process, keeps the issue status, clears the hold and queues a continuation", async () => {
    const { companyId, agentId, issueId, runId } = await seed(await deadPid());

    await reconcileAbandonedExecutionControl(db, new Date());

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.status).toBe("in_progress");
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
    const holds = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(holds.filter((hold) => hold.ownerType === "board" && ["active", "escalated"].includes(hold.status))).toHaveLength(0);
    const pending = await db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]));
    const next = pending.find((run) => run.agentId === agentId && run.id !== runId);
    expect(next).toBeTruthy();
    expect(JSON.stringify(next?.contextSnapshot).toLowerCase()).toContain("check current state before repeating external actions");
  });

  it("re-checks later instead of blocking while the provider process is still alive", async () => {
    const { companyId, issueId, runId } = await seed(process.pid);

    await reconcileAbandonedExecutionControl(db, new Date());

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run?.status).toBe("running");
    expect(run?.executionControlDeadlineAt && run.executionControlDeadlineAt.getTime()).toBeGreaterThan(Date.now());
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.status).toBe("in_progress");
  });

  it("settleUnrecoverableExecutions does not block when the local stop is verified (settle)", async () => {
    const { companyId, agentId, issueId, runId } = await seed(await deadPid());
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), executionControlDeadlineAt: null,
      errorCode: "process_lost" }).where(eq(heartbeatRuns.id, runId));
    await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", ownerType: "board", ownerAgentId: null,
      returnOwnerAgentId: agentId, cause: "execution_finalization_deadline_exceeded", fingerprint: `execution-control:${runId}`,
      evidence: { runId, providerOwnership: "unverified" }, nextAction: "Inspect", wakePolicy: null, maxAttempts: 3,
    });

    await settleUnrecoverableExecutions(db);

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.status).toBe("in_progress");
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
    const pending = await db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]));
    expect(pending.some((run) => run.agentId === agentId && run.id !== runId)).toBe(true);
  });

  it("settleUnrecoverableExecutions keeps a todo task and queues a continuation when the local stop is verified", async () => {
    const { companyId, agentId, issueId, runId } = await seed(await deadPid());
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), executionControlDeadlineAt: null,
      errorCode: "process_lost" }).where(eq(heartbeatRuns.id, runId));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
    await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", ownerType: "board", ownerAgentId: null,
      returnOwnerAgentId: agentId, cause: "execution_finalization_deadline_exceeded", fingerprint: `execution-control:${runId}`,
      evidence: { runId, providerOwnership: "unverified" }, nextAction: "Inspect", wakePolicy: null, maxAttempts: 3,
    });

    await settleUnrecoverableExecutions(db);

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.status).toBe("todo");
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
    const pending = await db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]));
    expect(pending.some((run) => run.agentId === agentId && run.id !== runId)).toBe(true);
  });
});
