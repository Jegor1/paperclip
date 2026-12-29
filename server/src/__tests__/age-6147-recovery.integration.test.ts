import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  authUsers,
  companies,
  createDb,
  issueApprovals,
  issueRelations,
  issueThreadInteractions,
  issues,
  type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { issueService } from "../services/issues.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { UNAVAILABLE_AGENT_HANDOFF_ACTION } from "../services/unavailable-agent-tasks.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("AGE-6147 recovery against the installed database schema", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;
  let directionId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-age-6147-");
    db = createDb(database.connectionString);
    await db.insert(authUsers).values({
      id: "local-board", name: "Local Board", email: "local@paperclip.test", createdAt: new Date(), updatedAt: new Date(),
    }).onConflictDoNothing();
    await instanceSettingsService(db).updateExperimental({ enableAgentChat: true });
  }, 120_000);
  afterAll(async () => {
    await (db as unknown as { $client?: { end(options: { timeout: number }): Promise<void> } })?.$client?.end({ timeout: 0 });
    await database?.cleanup();
  });
  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "AGE-6147", issuePrefix: `R${companyId.slice(0, 7)}`, requireBoardApprovalForNewAgents: false,
    });
    const [direction] = await db.insert(agents).values({
      companyId, name: "Direzione", role: "general", status: "idle", lifecycleState: "ready", adapterType: "process",
    }).returning();
    directionId = direction.id;
  });

  async function agentWithChatAndTask(name: string) {
    const [agent] = await db.insert(agents).values({
      companyId, name, role: "general", status: "idle", lifecycleState: "ready", adapterType: "process",
    }).returning();
    const svc = issueService(db);
    const chat = await svc.create(companyId, {
      title: "Chat aperta", conversationAgentId: agent.id, conversationUserId: "local-board",
      assigneeAgentId: agent.id, status: "in_review", conversationState: "waiting",
    });
    const task = await svc.create(companyId, { title: "Task ordinario", assigneeAgentId: agent.id, status: "todo" });
    return { agent, chat, task };
  }

  async function expectHandoff(agentId: string, chatId: string, taskId: string, status: string) {
    expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0]!.status).toBe(status);
    const [task] = await db.select().from(issues).where(eq(issues.id, taskId));
    expect(task!.assigneeAgentId).toBe(directionId);
    const [chat] = await db.select().from(issues).where(eq(issues.id, chatId));
    expect(chat).toMatchObject({ assigneeAgentId: agentId, conversationAgentId: agentId, status: "in_review" });
    const traces = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.action, UNAVAILABLE_AGENT_HANDOFF_ACTION),
    ));
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      entityType: "issue", entityId: chatId, agentId,
      details: expect.objectContaining({ reason: "conversation_identity_fixed", replacementAgentId: directionId }),
    });
  }

  it("pauses an agent with an open chat: ordinary task moves, the chat stays and is traced", async () => {
    const { agent, chat, task } = await agentWithChatAndTask("Sviluppo");
    await expect(createAgentLifecycle(db).pauseAgent(agent.id)).resolves.not.toBeNull();
    await expectHandoff(agent.id, chat.id, task.id, "paused");
  });

  it("terminates an agent with an open chat: ordinary task moves, the chat stays and is traced", async () => {
    const { agent, chat, task } = await agentWithChatAndTask("Sviluppo dismesso 05-12");
    await expect(createAgentLifecycle(db).terminateAgent(agent.id)).resolves.not.toBeNull();
    await expectHandoff(agent.id, chat.id, task.id, "terminated");
  });

  async function blockedOnDoneBlocker(extra: Partial<typeof issues.$inferInsert> = {}) {
    const [owner] = await db.insert(agents).values({
      companyId, name: "Owner", role: "engineer", status: "idle", lifecycleState: "ready", adapterType: "process",
    }).returning();
    const [blocker] = await db.insert(issues).values({ companyId, title: "Blocker", status: "done" }).returning();
    const [dependent] = await db.insert(issues).values({
      companyId, title: "Dependent", status: "blocked", assigneeAgentId: owner.id, ...extra,
    }).returning();
    await db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: dependent.id, type: "blocks" });
    return dependent;
  }

  async function expectStillBlocked(dependentId: string, descriptor: unknown = null) {
    expect(await issueService(db).resumeReadyBlockedDependent(dependentId)).toBe(false);
    const [row] = await db.select().from(issues).where(eq(issues.id, dependentId));
    expect(row).toMatchObject({ status: "blocked", unblockDescriptor: descriptor });
  }

  it("resumes a dependent whose only gate was the closed blocker", async () => {
    const dependent = await blockedOnDoneBlocker();
    expect(await issueService(db).resumeReadyBlockedDependent(dependent.id)).toBe(true);
    expect((await db.select().from(issues).where(eq(issues.id, dependent.id)))[0]!.status).toBe("todo");
  });

  it("keeps blocked a dependent whose unblock is owned by the board", async () => {
    const descriptor = { owner: "board", action: "Decidere il rilascio" };
    const dependent = await blockedOnDoneBlocker({ unblockDescriptor: descriptor as never });
    await expectStillBlocked(dependent.id, descriptor);
  });

  it("keeps blocked a dependent with a pending interaction", async () => {
    const dependent = await blockedOnDoneBlocker();
    await db.insert(issueThreadInteractions).values({
      companyId, issueId: dependent.id, kind: "request_confirmation", status: "pending",
      continuationPolicy: "wake_assignee_on_accept", payload: { version: 1, prompt: "Procedo?" } as never,
    });
    await expectStillBlocked(dependent.id);
  });

  it("keeps blocked a dependent with a pending approval", async () => {
    const dependent = await blockedOnDoneBlocker();
    const [approval] = await db.insert(approvals).values({
      companyId, type: "request_board_approval", status: "pending", payload: { title: "Approva" },
    }).returning();
    await db.insert(issueApprovals).values({ companyId, issueId: dependent.id, approvalId: approval.id });
    await expectStillBlocked(dependent.id);
  });
});
