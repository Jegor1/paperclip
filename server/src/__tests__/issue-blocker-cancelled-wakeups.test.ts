import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueThreadInteractions,
  issueTreeHoldMembers,
  issueTreeHolds,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockWakeup = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({
    wakeup: mockWakeup,
    cancelRun: vi.fn(async () => undefined),
  }),
}));

const { issueService, executeIssuePostCommitActions } = await import("../services/issues.js");
const { issueTreeControlService } = await import("../services/issue-tree-control.js");

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres blocker-cancelled wake tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function cancelledWakeCalls() {
  return mockWakeup.mock.calls.filter(
    (call) => ((call as unknown[])[1] as { reason?: string } | undefined)?.reason === "issue_blocker_cancelled",
  ) as unknown as Array<[string, Record<string, unknown>]>;
}

// Blocco annullato (AGE-7104): every transition to cancelled goes through
// issueService.update, which queues the wake as a post-commit action.
describeEmbeddedPostgres("blocker cancelled wakes (AGE-7104)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-blocker-cancelled-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  beforeEach(() => {
    mockWakeup.mockClear();
  });

  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(activityLog);
    await db.delete(issueTreeHoldMembers);
    await db.delete(issueTreeHolds);
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(blockerStatus: "todo" | "cancelled" = "todo") {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentOne = randomUUID();
    const agentTwo = randomUUID();
    const otherAgent = randomUUID();
    for (const id of [companyId, otherCompanyId]) {
      await db.insert(companies).values({
        id,
        name: "Paperclip",
        issuePrefix: `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
    }
    for (const [id, company] of [[agentOne, companyId], [agentTwo, companyId], [otherAgent, otherCompanyId]] as const) {
      await db.insert(agents).values({
        id,
        companyId: company,
        name: `Agent ${id.slice(0, 4)}`,
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
    }
    const rootId = randomUUID();
    const blockerId = randomUUID();
    const dependentOne = randomUUID();
    const dependentTwo = randomUUID();
    const notBlocked = randomUUID();
    const unassigned = randomUUID();
    const foreignDependent = randomUUID();
    await db.insert(issues).values([
      { id: rootId, companyId, title: "Root", status: "done", priority: "medium" },
      {
        id: blockerId,
        companyId,
        parentId: rootId,
        title: "Blocker A",
        status: blockerStatus,
        priority: "medium",
        ...(blockerStatus === "cancelled" ? { cancelledAt: new Date() } : {}),
      },
      { id: dependentOne, companyId, title: "Dep 1", status: "blocked", priority: "medium", assigneeAgentId: agentOne },
      { id: dependentTwo, companyId, title: "Dep 2", status: "blocked", priority: "medium", assigneeAgentId: agentTwo },
      { id: notBlocked, companyId, title: "Not blocked", status: "todo", priority: "medium", assigneeAgentId: agentOne },
      { id: unassigned, companyId, title: "Unassigned", status: "blocked", priority: "medium" },
      {
        id: foreignDependent,
        companyId: otherCompanyId,
        title: "Foreign",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: otherAgent,
      },
    ]);
    await db.insert(issueRelations).values(
      [dependentOne, dependentTwo, notBlocked, unassigned, foreignDependent].map((relatedIssueId) => ({
        companyId,
        issueId: blockerId,
        relatedIssueId,
        type: "blocks",
      })),
    );
    return { companyId, rootId, blockerId, dependentOne, dependentTwo, agentOne, agentTwo };
  }

  function expectOneWakePerDependent(
    blockerId: string,
    expected: Array<[agentId: string, dependentId: string]>,
  ) {
    const calls = cancelledWakeCalls();
    expect(calls).toHaveLength(expected.length);
    for (const [agentId, dependentId] of expected) {
      const matching = calls.filter(([calledAgent, opts]) =>
        calledAgent === agentId && (opts.payload as { dependentIssueId?: string }).dependentIssueId === dependentId,
      );
      expect(matching).toHaveLength(1);
      expect(matching[0][1]).toMatchObject({
        reason: "issue_blocker_cancelled",
        idempotencyKey: expect.stringMatching(new RegExp(`^issue_blocker_cancelled:${dependentId}:${blockerId}:`)),
        payload: {
          issueId: dependentId,
          dependentIssueId: dependentId,
          cancelledBlockerIssueId: blockerId,
          wakeLabel: "blocco annullato",
          mutation: "blocker_cancelled",
        },
        contextSnapshot: expect.objectContaining({
          taskId: dependentId,
          wakeReason: "issue_blocker_cancelled",
          cancelledBlockerIssueId: blockerId,
        }),
      });
    }
    expect(mockWakeup).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "issue_blockers_resolved" }),
    );
  }

  async function relationTargets(blockerId: string) {
    const rows = await db
      .select({ relatedIssueId: issueRelations.relatedIssueId })
      .from(issueRelations)
      .where(eq(issueRelations.issueId, blockerId));
    return rows.map((row) => row.relatedIssueId);
  }

  it("wakes each blocked dependent once when update cancels the blocker, keeping the relation", async () => {
    const seeded = await seed();
    await issueService(db).update(seeded.blockerId, { status: "cancelled" });

    expectOneWakePerDependent(seeded.blockerId, [
      [seeded.agentOne, seeded.dependentOne],
      [seeded.agentTwo, seeded.dependentTwo],
    ]);
    expect(await relationTargets(seeded.blockerId)).toHaveLength(5);
  });

  it("wakes only after commit when the cancel runs in a caller transaction (decisions, pipelines)", async () => {
    const seeded = await seed();
    const actions: Parameters<typeof executeIssuePostCommitActions>[1][number][] = [];
    await db.transaction(async (tx) => {
      await issueService(db).update(seeded.blockerId, { status: "cancelled" }, tx, [], actions);
    });
    expect(cancelledWakeCalls()).toHaveLength(0);

    await executeIssuePostCommitActions(db, actions);
    expectOneWakePerDependent(seeded.blockerId, [
      [seeded.agentOne, seeded.dependentOne],
      [seeded.agentTwo, seeded.dependentTwo],
    ]);
  });

  it("wakes dependents when a tree hold cascade cancels the blocker (no PATCH, no comment)", async () => {
    const seeded = await seed();
    const tree = issueTreeControlService(db);
    const hold = await tree.createHold(seeded.companyId, seeded.rootId, {
      mode: "cancel",
      reason: "bad plan",
      actor: { actorType: "user", actorId: "board-user", userId: "board-user" },
    });
    const result = await tree.cancelIssueStatusesForHold(seeded.companyId, seeded.rootId, hold.hold.id);
    expect(result.updatedIssueIds).toEqual([seeded.blockerId]);

    expectOneWakePerDependent(seeded.blockerId, [
      [seeded.agentOne, seeded.dependentOne],
      [seeded.agentTwo, seeded.dependentTwo],
    ]);
    expect(await relationTargets(seeded.blockerId)).toHaveLength(5);
  });

  it("does not wake anyone when the blocker was already cancelled or moves to a non-cancelled status", async () => {
    const already = await seed("cancelled");
    await issueService(db).update(already.blockerId, { status: "cancelled" });
    expect(cancelledWakeCalls()).toHaveLength(0);

    const done = await seed();
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, done.blockerId));
    await issueService(db).update(done.blockerId, { status: "in_review" });
    expect(cancelledWakeCalls()).toHaveLength(0);
  });

  it("does not wake twice for the same cancellation when a wake already exists", async () => {
    const seeded = await seed();
    const actions: Parameters<typeof executeIssuePostCommitActions>[1][number][] = [];
    await db.transaction(async (tx) => {
      await issueService(db).update(seeded.blockerId, { status: "cancelled" }, tx, [], actions);
    });
    const [blocker] = await db.select().from(issues).where(eq(issues.id, seeded.blockerId));
    await db.insert(agentWakeupRequests).values({
      companyId: seeded.companyId,
      agentId: seeded.agentOne,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blocker_cancelled",
      status: "queued",
      idempotencyKey: `issue_blocker_cancelled:${seeded.dependentOne}:${seeded.blockerId}:${blocker.cancelledAt!.toISOString()}`,
    });

    await executeIssuePostCommitActions(db, [...actions, ...actions]);
    expectOneWakePerDependent(seeded.blockerId, [[seeded.agentTwo, seeded.dependentTwo]]);
  });
});
