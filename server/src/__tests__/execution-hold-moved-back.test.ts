import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("resolved no-replay hold after the issue was moved back (AGE-11875 H4)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-hold-moved-back-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueRecoveryActions);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed(status: string) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const prefix = `HM${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Hold Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle" as never,
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Fermo", status: "blocked", priority: "medium",
      assigneeAgentId: agentId, issueNumber: 1, identifier: `${prefix}-1` } as never);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "automation", status: "failed",
      contextSnapshot: { issueId }, startedAt: new Date(Date.now() - 600_000), finishedAt: new Date(Date.now() - 500_000) } as never);
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", ownerType: "board", previousOwnerAgentId: agentId,
      returnOwnerAgentId: agentId, cause: "execution_finalization_deadline_exceeded", fingerprint: `hold:${issueId}`,
      evidence: { runId, automaticRecovery: { replay: "blocked" } }, nextAction: "Board operator", wakePolicy: { type: "board_escalation" },
    });
    await db.update(issueRecoveryActions).set({ status: "resolved", outcome: "blocked", resolvedAt: new Date() }).where(eq(issueRecoveryActions.id, action.id));
    if (status !== "blocked") {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await db.update(issues).set({ status, updatedAt: new Date() }).where(eq(issues.id, issueId));
      await db.insert(activityLog).values({ companyId, actorType: "user", actorId: "board", action: "issue.updated",
        entityType: "issue", entityId: issueId, details: { status, previousStatus: "blocked" } } as never);
    }
    return { companyId, issueId, actionId: action.id };
  }

  it("keeps blocking while the issue stays blocked", async () => {
    const { companyId, issueId, actionId } = await seed("blocked");
    expect(await getExecutionBlocker(db, companyId, issueId)).toMatchObject({ recoveryActionId: actionId });
  });

  it.each(["todo", "in_progress"])("stops blocking once the issue was later moved back to %s", async (status) => {
    const { companyId, issueId } = await seed(status);
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
  });
});
