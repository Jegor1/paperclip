import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  approvals,
  companies,
  createDb,
  heartbeatRuns,
  issueApprovals,
  issueRelations,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";
import { buildIssueGraphLivenessIncidentKey } from "../services/recovery/origins.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue blocker attention tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue blocker attention", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-blocker-attention-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function createCompany(prefix = "PBA") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const pausedAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Company ${prefix}`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: `${prefix} Agent`,
        role: "engineer",
        status: "idle",
      },
      {
        id: pausedAgentId,
        companyId,
        name: `${prefix} Paused`,
        role: "engineer",
        status: "paused",
      },
    ]);
    return { companyId, agentId, pausedAgentId };
  }

  async function insertIssue(input: {
    companyId: string;
    id?: string;
    identifier: string;
    title: string;
    status: string;
    parentId?: string | null;
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
    originKind?: string | null;
    originId?: string | null;
    originFingerprint?: string | null;
    executionState?: Record<string, unknown> | null;
    description?: string | null;
  }) {
    const id = input.id ?? randomUUID();
    await db.insert(issues).values({
      id,
      companyId: input.companyId,
      identifier: input.identifier,
      title: input.title,
      status: input.status,
      priority: "medium",
      parentId: input.parentId ?? null,
      assigneeAgentId: input.assigneeAgentId ?? null,
      assigneeUserId: input.assigneeUserId ?? null,
      originKind: input.originKind ?? "manual",
      originId: input.originId ?? null,
      originFingerprint: input.originFingerprint ?? "default",
      executionState: input.executionState ?? null,
      description: input.description ?? null,
    });
    return id;
  }

  async function block(input: { companyId: string; blockerIssueId: string; blockedIssueId: string }) {
    await db.insert(issueRelations).values({
      companyId: input.companyId,
      issueId: input.blockerIssueId,
      relatedIssueId: input.blockedIssueId,
      type: "blocks",
    });
  }

  async function activeRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    status?: string;
    current?: boolean;
    scheduledRetryAt?: Date;
  }) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      status: input.status ?? "running",
      contextSnapshot: { issueId: input.issueId },
      scheduledRetryAt: input.scheduledRetryAt,
    });
    if (input.current !== false) {
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, input.issueId));
    }
    return runId;
  }

  it("classifies a blocked parent as covered when its child has a running execution path", async () => {
    const { companyId, agentId } = await createCompany("PBC");
    const parentId = await insertIssue({ companyId, identifier: "PBC-1", title: "Parent", status: "blocked" });
    const childId = await insertIssue({
      companyId,
      identifier: "PBC-2",
      title: "Running child",
      status: "todo",
      parentId,
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: childId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: childId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_child",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBC-2",
    });
  });

  it("classifies an assigned backlog blocker leaf without a waiting path as attention-needed", async () => {
    const { companyId, agentId } = await createCompany("PBB");
    const parentId = await insertIssue({ companyId, identifier: "PBB-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBB-2",
      title: "Parked assigned blocker",
      status: "backlog",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      stalledBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBB-2",
    });
  });

  it("classifies a human-owned backlog blocker as an explicit wait, not covered", async () => {
    const { companyId } = await createCompany("PBU");
    const parentId = await insertIssue({ companyId, identifier: "PBU-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBU-2",
      title: "Human-owned parked blocker",
      status: "backlog",
      assigneeUserId: "board-user-1",
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "stalled",
      reason: "explicit_wait",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      waitingBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBU-2",
      blockingTreeLive: false,
    });
  });

  describe("AGE-7106: covered only with a live execution path on the final link", () => {
    async function wake(input: {
      companyId: string;
      agentId: string;
      issueId: string;
      status?: string;
      ageMs?: number;
    }) {
      const at = new Date(Date.now() - (input.ageMs ?? 0));
      await db.insert(agentWakeupRequests).values({
        companyId: input.companyId,
        agentId: input.agentId,
        source: "automation",
        reason: "issue_assigned",
        payload: { issueId: input.issueId },
        status: input.status ?? "queued",
        requestedAt: at,
        createdAt: at,
      });
    }

    async function addAgent(companyId: string, name: string) {
      const id = randomUUID();
      await db.insert(agents).values({ id, companyId, name, role: "engineer", status: "idle" });
      return id;
    }

    async function chain(prefix: string, leaf: { status: string; assigneeAgentId?: string | null; assigneeUserId?: string | null }) {
      const { companyId, agentId } = await createCompany(prefix);
      const parentId = await insertIssue({ companyId, identifier: `${prefix}-1`, title: "Parent", status: "blocked" });
      const middleId = await insertIssue({ companyId, identifier: `${prefix}-2`, title: "Middle", status: "blocked" });
      const leafId = await insertIssue({
        companyId,
        identifier: `${prefix}-3`,
        title: "Final link",
        status: leaf.status,
        assigneeAgentId: leaf.assigneeAgentId === undefined ? agentId : leaf.assigneeAgentId,
        assigneeUserId: leaf.assigneeUserId ?? null,
      });
      await block({ companyId, blockerIssueId: middleId, blockedIssueId: parentId });
      await block({ companyId, blockerIssueId: leafId, blockedIssueId: middleId });
      return { companyId, agentId, parentId, middleId, leafId };
    }

    async function attentionOf(companyId: string, parentId: string) {
      return (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId)
        ?.blockerAttention;
    }

    const notCovered = { coveredBlockerCount: 0, blockingTreeLive: false };
    const covered = { state: "covered", coveredBlockerCount: 1, attentionBlockerCount: 0, blockingTreeLive: true };

    it.each(["todo", "in_progress"])("does not cover a %s final link without an execution path", async (status) => {
      const c = await chain(status === "todo" ? "LVA" : "LVB", { status });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({
        ...notCovered,
        state: "needs_attention",
        terminalBlockerIssueId: c.leafId,
      });
    });

    it("does not cover an in_review final link assigned to a person", async () => {
      const c = await chain("LVC", { status: "in_review", assigneeAgentId: null, assigneeUserId: "board-user-1" });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({
        ...notCovered,
        state: "stalled",
        reason: "explicit_wait",
        waitingBlockerCount: 1,
      });
    });

    it("does not cover a final link with only an orphaned deferred wake", async () => {
      const c = await chain("LVD", { status: "todo" });
      await wake({ ...c, issueId: c.leafId, status: "deferred_issue_execution", ageMs: 11 * 60_000 });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({ ...notCovered, state: "needs_attention" });
    });

    it("does not cover a final link with only a recent orphaned deferred wake", async () => {
      const c = await chain("LVM", { status: "todo" });
      await wake({ ...c, issueId: c.leafId, status: "deferred_issue_execution", ageMs: 60_000 });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({ ...notCovered, state: "needs_attention" });
    });

    it("does not cover a stopped final link through a run on the intermediate link", async () => {
      const c = await chain("LVN", { status: "todo" });
      await activeRun({ ...c, issueId: c.middleId, status: "running" });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({
        ...notCovered,
        state: "needs_attention",
        terminalBlockerIssueId: c.leafId,
      });
    });

    it("does not cover with a current run whose context names no issue", async () => {
      const c = await chain("LVO", { status: "todo" });
      const runId = await activeRun({ ...c, issueId: c.leafId, status: "queued" });
      await db.update(heartbeatRuns).set({ contextSnapshot: {} }).where(eq(heartbeatRuns.id, runId));
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({ ...notCovered, state: "needs_attention" });
    });

    it("does not cover a final link with only a pending approval", async () => {
      const c = await chain("LVE", { status: "todo" });
      const approvalId = randomUUID();
      await db.insert(approvals).values({
        id: approvalId,
        companyId: c.companyId,
        type: "request_board_approval",
        status: "pending",
        payload: { title: "Approve" },
      });
      await db.insert(issueApprovals).values({ companyId: c.companyId, issueId: c.leafId, approvalId });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({
        ...notCovered,
        state: "stalled",
        reason: "explicit_wait",
      });
    });

    it.each(["running", "queued"])("covers a final link with a valid %s run", async (status) => {
      const c = await chain(status === "running" ? "LVF" : "LVG", { status: "todo" });
      await activeRun({ ...c, issueId: c.leafId, status });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject(covered);
    });

    it("covers a final link with a valid queued wake", async () => {
      const c = await chain("LVH", { status: "todo" });
      await wake({ ...c, issueId: c.leafId });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject(covered);
    });

    it("covers a final link with an old deferred wake whose holder is alive", async () => {
      const c = await chain("LVI", { status: "todo" });
      await wake({ ...c, issueId: c.leafId, status: "deferred_issue_execution", ageMs: 11 * 60_000 });
      await activeRun({ ...c, issueId: c.leafId, status: "scheduled_retry", current: false });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject(covered);
    });

    it("does not cover with a run or wake of another issue", async () => {
      const c = await chain("LVJ", { status: "todo" });
      const otherId = await insertIssue({ companyId: c.companyId, identifier: "LVJ-9", title: "Other", status: "todo" });
      await wake({ ...c, issueId: otherId });
      const runId = await activeRun({ ...c, issueId: otherId, current: false });
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, c.leafId));
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({ ...notCovered, state: "needs_attention" });
    });

    it("does not cover with a wake of another company", async () => {
      const c = await chain("LVK", { status: "todo" });
      const other = await createCompany("LVX");
      await wake({ companyId: other.companyId, agentId: other.agentId, issueId: c.leafId });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({ ...notCovered, state: "needs_attention" });
    });

    it("does not cover with a run or wake of a former assignee", async () => {
      const c = await chain("LVL", { status: "todo" });
      const formerId = await addAgent(c.companyId, "Former assignee");
      await wake({ companyId: c.companyId, agentId: formerId, issueId: c.leafId });
      await wake({
        companyId: c.companyId,
        agentId: formerId,
        issueId: c.leafId,
        status: "deferred_issue_execution",
        ageMs: 11 * 60_000,
      });
      await activeRun({ companyId: c.companyId, agentId: formerId, issueId: c.leafId });
      expect(await attentionOf(c.companyId, c.parentId)).toMatchObject({ ...notCovered, state: "needs_attention" });
    });
  });

  it("treats a blocked issue with an unblockDescriptor and no blockers as a covered external wait", async () => {
    const { companyId, agentId } = await createCompany("PBD");
    const withId = await insertIssue({ companyId, identifier: "PBD-1", title: "Waiting external", status: "blocked", assigneeAgentId: agentId });
    const withoutId = await insertIssue({ companyId, identifier: "PBD-2", title: "No way out", status: "blocked", assigneeAgentId: agentId });
    await db.update(issues).set({ unblockDescriptor: { owner: { agentId }, action: "Wait for vendor reply" } }).where(eq(issues.id, withId));

    const list = await svc.list(companyId, { status: "blocked" });
    expect(list.find((i) => i.id === withId)?.blockerAttention).toMatchObject({ state: "covered", reason: "active_dependency" });
    expect(list.find((i) => i.id === withoutId)?.blockerAttention).toMatchObject({ state: "needs_attention", reason: "attention_required" });
  });

  it("keeps mixed blockers attention-required when any path lacks active work", async () => {
    const { companyId, agentId } = await createCompany("PBM");
    const parentId = await insertIssue({ companyId, identifier: "PBM-1", title: "Parent", status: "blocked" });
    const activeChildId = await insertIssue({
      companyId,
      identifier: "PBM-2",
      title: "Running child",
      status: "todo",
      parentId,
      assigneeAgentId: agentId,
    });
    const idleBlockerId = await insertIssue({
      companyId,
      identifier: "PBM-3",
      title: "Idle blocker",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: activeChildId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: idleBlockerId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: activeChildId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 2,
      coveredBlockerCount: 1,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBM-3",
    });
  });

  it("ignores cancelled direct children when counting unresolved blocker attention", async () => {
    const { companyId, agentId } = await createCompany("PBD");
    const parentId = await insertIssue({ companyId, identifier: "PBD-1", title: "Parent", status: "blocked" });
    const activeBlockerOneId = await insertIssue({
      companyId,
      identifier: "PBD-2",
      title: "Running dependency one",
      status: "todo",
      assigneeAgentId: agentId,
    });
    const activeBlockerTwoId = await insertIssue({
      companyId,
      identifier: "PBD-3",
      title: "Running dependency two",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await insertIssue({
      companyId,
      identifier: "PBD-4",
      title: "Cancelled child",
      status: "cancelled",
      parentId,
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: activeBlockerOneId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: activeBlockerTwoId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: activeBlockerOneId });
    await activeRun({ companyId, agentId, issueId: activeBlockerTwoId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_dependency",
      unresolvedBlockerCount: 2,
      coveredBlockerCount: 2,
      stalledBlockerCount: 0,
      attentionBlockerCount: 0,
    });
    expect(parent?.blockerAttention?.sampleBlockerIdentifier).not.toBe("PBD-4");
  });

  it("counts a cancelled blocker as resolved in blocker attention (AGE-10350)", async () => {
    const { companyId, agentId } = await createCompany("PBK");
    const parentId = await insertIssue({ companyId, identifier: "PBK-1", title: "Parent", status: "blocked" });
    const activeBlockerId = await insertIssue({
      companyId,
      identifier: "PBK-2",
      title: "Running dependency",
      status: "todo",
      assigneeAgentId: agentId,
    });
    const cancelledBlockerId = await insertIssue({
      companyId,
      identifier: "PBK-3",
      title: "Cancelled dependency",
      status: "cancelled",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: activeBlockerId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: cancelledBlockerId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: activeBlockerId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_dependency",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
      blockingTreeLive: true,
    });
  });

  it("does not let a cancelled link keep a chain alive or stalled (AGE-10350)", async () => {
    const { companyId, agentId } = await createCompany("PBL");
    const parentId = await insertIssue({ companyId, identifier: "PBL-1", title: "Parent", status: "blocked" });
    const middleId = await insertIssue({
      companyId,
      identifier: "PBL-2",
      title: "Middle",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    const cancelledLeafId = await insertIssue({
      companyId,
      identifier: "PBL-3",
      title: "Cancelled leaf",
      status: "cancelled",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: middleId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: cancelledLeafId, blockedIssueId: middleId });
    await activeRun({ companyId, agentId, issueId: middleId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    // The middle link has no unresolved blocker left, so its own run covers it.
    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
      blockingTreeLive: true,
    });
  });

  it("covers recursive blocker chains when the downstream leaf has active work", async () => {
    const { companyId, agentId } = await createCompany("PBR");
    const parentId = await insertIssue({ companyId, identifier: "PBR-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({ companyId, identifier: "PBR-2", title: "Blocked dependency", status: "blocked" });
    const leafId = await insertIssue({
      companyId,
      identifier: "PBR-3",
      title: "Running leaf",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: leafId, blockedIssueId: blockerId });
    await activeRun({ companyId, agentId, issueId: leafId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      reason: "active_dependency",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBR-3",
    });
  });

  it("does not let another company's active run cover the blocker", async () => {
    const { companyId, agentId } = await createCompany("PBS");
    const other = await createCompany("PBT");
    const parentId = await insertIssue({ companyId, identifier: "PBS-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBS-2",
      title: "Same-company blocker",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await activeRun({ companyId: other.companyId, agentId: other.agentId, issueId: blockerId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBS-2",
    });
  });

  it("does not cover a blocker from a stale run the issue no longer owns", async () => {
    const { companyId, agentId } = await createCompany("PBX");
    const parentId = await insertIssue({ companyId, identifier: "PBX-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBX-2",
      title: "Previously running blocker",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: blockerId, current: false });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBX-2",
    });
  });

  it("flags a chain whose leaf is in_review without an action path as stalled", async () => {
    const { companyId, agentId } = await createCompany("PBV");
    const parentId = await insertIssue({ companyId, identifier: "PBV-1", title: "Parent", status: "blocked" });
    const reviewLeafId = await insertIssue({
      companyId,
      identifier: "PBV-2",
      title: "Stalled review leaf",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: reviewLeafId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "stalled",
      reason: "stalled_review",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      stalledBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleBlockerIdentifier: "PBV-2",
      sampleStalledBlockerIdentifier: "PBV-2",
    });
  });

  it("does not flag an in_review leaf as stalled when an active run is still progressing it", async () => {
    const { companyId, agentId } = await createCompany("PBW");
    const parentId = await insertIssue({ companyId, identifier: "PBW-1", title: "Parent", status: "blocked" });
    const reviewLeafId = await insertIssue({
      companyId,
      identifier: "PBW-2",
      title: "Active review leaf",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: reviewLeafId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: reviewLeafId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "covered",
      stalledBlockerCount: 0,
    });
  });

  it("flags a deep chain whose leaf is stalled in_review through multiple layers", async () => {
    const { companyId, agentId } = await createCompany("PBZ");
    const rootId = await insertIssue({ companyId, identifier: "PBZ-1", title: "Root", status: "blocked" });
    const midId = await insertIssue({ companyId, identifier: "PBZ-2", title: "Mid blocker", status: "blocked" });
    const leafId = await insertIssue({
      companyId,
      identifier: "PBZ-3",
      title: "Stalled leaf",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: midId, blockedIssueId: rootId });
    await block({ companyId, blockerIssueId: leafId, blockedIssueId: midId });

    const root = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === rootId);

    expect(root?.blockerAttention).toMatchObject({
      state: "stalled",
      reason: "stalled_review",
      stalledBlockerCount: 1,
      sampleStalledBlockerIdentifier: "PBZ-3",
    });
  });

  it("returns the direct path and link details when an intermediate blocker is selected", async () => {
    const { companyId, agentId } = await createCompany("PBI");
    const rootId = await insertIssue({ companyId, identifier: "PBI-1", title: "Root", status: "blocked" });
    const directId = await insertIssue({
      companyId,
      identifier: "PBI-2",
      title: "Direct blocker",
      status: "blocked",
    });
    const intermediateId = await insertIssue({
      companyId,
      identifier: "PBI-3",
      title: "Stalled intermediate review",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    const leafId = await insertIssue({
      companyId,
      identifier: "PBI-4",
      title: "Downstream leaf",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: directId, blockedIssueId: rootId });
    await block({ companyId, blockerIssueId: intermediateId, blockedIssueId: directId });
    await block({ companyId, blockerIssueId: leafId, blockedIssueId: intermediateId });

    const root = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === rootId);

    expect(root?.blockerAttention).toMatchObject({
      state: "stalled",
      directBlockerIssueId: directId,
      terminalBlockerIssueId: intermediateId,
      terminalBlocker: {
        id: intermediateId,
        identifier: "PBI-3",
        title: "Stalled intermediate review",
      },
    });
  });

  it("prefers needs_attention over stalled when the chain also has a hard attention case", async () => {
    const { companyId, agentId } = await createCompany("PBQ");
    const parentId = await insertIssue({ companyId, identifier: "PBQ-1", title: "Parent", status: "blocked" });
    const reviewLeafId = await insertIssue({
      companyId,
      identifier: "PBQ-2",
      title: "Stalled review leaf",
      status: "in_review",
      assigneeAgentId: agentId,
    });
    const unassignedLeafId = await insertIssue({
      companyId,
      identifier: "PBQ-3",
      title: "Unassigned blocker",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: reviewLeafId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: unassignedLeafId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "stalled",
      reason: "stalled_review",
      coveredBlockerCount: 0,
      stalledBlockerCount: 1,
      attentionBlockerCount: 0,
      sampleStalledBlockerIdentifier: "PBQ-2",
    });
  });

  it("treats open liveness escalation blockers as explicit waits without a live run", async () => {
    const { companyId, agentId } = await createCompany("PBL");
    const parentId = await insertIssue({ companyId, identifier: "PBL-1", title: "Parent", status: "blocked" });
    const cancelledLeafId = await insertIssue({
      companyId,
      identifier: "PBL-2",
      title: "Cancelled blocker",
      status: "cancelled",
      assigneeAgentId: agentId,
    });
    const incidentKey = [
      "harness_liveness",
      companyId,
      parentId,
      "blocked_by_cancelled_issue",
      cancelledLeafId,
    ].join(":");
    const escalationId = await insertIssue({
      companyId,
      identifier: "PBL-3",
      title: "Liveness escalation",
      status: "todo",
      assigneeAgentId: agentId,
      originKind: "harness_liveness_escalation",
      originId: incidentKey,
      originFingerprint: [
        "harness_liveness_leaf",
        companyId,
        "blocked_by_cancelled_issue",
        cancelledLeafId,
      ].join(":"),
    });
    await block({ companyId, blockerIssueId: cancelledLeafId, blockedIssueId: parentId });
    await block({ companyId, blockerIssueId: escalationId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { status: "blocked,todo" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "stalled",
      reason: "explicit_wait",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      waitingBlockerCount: 1,
      attentionBlockerCount: 0,
      blockingTreeLive: false,
    });
  });

  it("does not report a cancelled blocker as the blocked-inbox leaf (AGE-10350)", async () => {
    const { companyId, agentId } = await createCompany("PBLX");
    const parentId = await insertIssue({ companyId, identifier: "PBLX-1", title: "Parent", status: "blocked" });
    const cancelledLeafId = await insertIssue({
      companyId,
      identifier: "PBLX-2",
      title: "Cancelled blocker",
      status: "cancelled",
      assigneeAgentId: agentId,
    });
    await insertIssue({
      companyId,
      identifier: "PBLX-3",
      title: "Cancelled liveness escalation",
      status: "cancelled",
      assigneeAgentId: agentId,
      originKind: "harness_liveness_escalation",
      originId: [
        "harness_liveness",
        companyId,
        parentId,
        "blocked_by_cancelled_issue",
        cancelledLeafId,
      ].join(":"),
    });
    await block({ companyId, blockerIssueId: cancelledLeafId, blockedIssueId: parentId });

    const parent = (await svc.list(companyId, { attention: "blocked" })).find((issue) => issue.id === parentId);

    // AGE-10350: a cancelled blocker is resolved, so it is never the leaf of a blocked-inbox finding.
    expect(parent?.blockedInboxAttention?.reason).not.toBe("blocked_by_cancelled_issue");
    expect(parent?.blockedInboxAttention?.leafIssue?.id).not.toBe(cancelledLeafId);
    const openParent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);
    expect(openParent?.blockerAttention?.unresolvedBlockerCount).toBe(0);
    expect(openParent?.blockerAttention?.terminalBlockerIssueId).not.toBe(cancelledLeafId);
  });

  it("does not treat an expired scheduled retry as actively covered work", async () => {
    const pinnedNow = new Date("2026-08-20T12:00:00.000Z");
    const expiredRetryAt = new Date(pinnedNow.getTime() - 60_000);
    const { companyId, agentId } = await createCompany("PBY");
    const parentId = await insertIssue({ companyId, identifier: "PBY-1", title: "Parent", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "PBY-2",
      title: "Retrying blocker",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await activeRun({
      companyId,
      agentId,
      issueId: blockerId,
      status: "scheduled_retry",
      scheduledRetryAt: expiredRetryAt,
    });

    const parent = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === parentId);

    expect(parent?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      unresolvedBlockerCount: 1,
      coveredBlockerCount: 0,
      attentionBlockerCount: 1,
      sampleBlockerIdentifier: "PBY-2",
    });
  });

  it("returns blocked inbox attention for an unassigned blocker leaf and supports count/search", async () => {
    const { companyId } = await createCompany("BIA");
    const parentId = await insertIssue({ companyId, identifier: "BIA-1", title: "Blocked source", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "BIA-2",
      title: "Unassigned leaf",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });

    const rows = await svc.list(companyId, { attention: "blocked", q: "BIA-2" });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(parentId);
    expect(rows[0]?.blockedBy).toEqual([
      expect.objectContaining({ id: blockerId, identifier: "BIA-2" }),
    ]);
    expect(rows[0]?.blockedInboxAttention).toMatchObject({
      kind: "blocked",
      state: "needs_attention",
      reason: "blocked_by_unassigned_issue",
      severity: "critical",
      owner: { type: "unknown", agentId: null, userId: null },
      action: { label: "Assign blocker" },
      leafIssue: { id: blockerId, identifier: "BIA-2" },
      redaction: { secretFieldsOmitted: true },
    });
    await expect(svc.count(companyId, { attention: "blocked" })).resolves.toBe(1);
  });

  it("does not surface a cancelled dependency as blocked attention on a todo source (AGE-10350)", async () => {
    const { companyId, agentId } = await createCompany("BICX");
    const sourceId = await insertIssue({
      companyId,
      identifier: "BICX-1",
      title: "Dispatch-suppressed source",
      status: "todo",
      assigneeAgentId: agentId,
    });
    const blockerId = await insertIssue({
      companyId,
      identifier: "BICX-2",
      title: "Cancelled dependency",
      status: "cancelled",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: sourceId });

    const rows = await svc.list(companyId, { attention: "blocked" });
    const source = rows.find((issue) => issue.id === sourceId);

    // AGE-10350: the cancelled dependency is resolved; the todo source is not blocked.
    expect(source).toBeUndefined();
  });

  it("redacts external wait details from blocked inbox payloads and search", async () => {
    const { companyId } = await createCompany("BIX");
    const owner = "Private Vendor Security Team";
    const action = "Send the confidential access token for customer Alpha";
    const issueId = await insertIssue({
      companyId,
      identifier: "BIX-1",
      title: "Blocked on vendor",
      status: "blocked",
      description: [
        "Public context stays visible.",
        `external owner: ${owner}`,
        `external action: ${action}`,
        "Continue after the vendor confirms receipt.",
      ].join("\n"),
    });

    const rows = await svc.list(companyId, { attention: "blocked" });
    const issue = rows.find((row) => row.id === issueId);

    expect(issue?.description).toContain("Public context stays visible.");
    expect(issue?.description).toContain("Continue after the vendor confirms receipt.");
    expect(issue?.description).not.toContain(owner);
    expect(issue?.description).not.toContain(action);
    expect(issue?.blockedInboxAttention).toMatchObject({
      state: "external_wait",
      reason: "external_owner_action",
      owner: { type: "external", label: null },
      action: { label: "External owner action", detail: null },
      redaction: { externalDetailsRedacted: true, secretFieldsOmitted: true },
    });
    expect(JSON.stringify(issue?.blockedInboxAttention)).not.toContain(owner);
    expect(JSON.stringify(issue?.blockedInboxAttention)).not.toContain(action);

    await expect(svc.list(companyId, { attention: "blocked", q: owner })).resolves.toEqual([]);
    await expect(svc.count(companyId, { attention: "blocked", q: action })).resolves.toBe(0);
    await expect(svc.count(companyId, { attention: "blocked", q: "Public context" })).resolves.toBe(1);
  });

  it("excludes healthy active blockers from blocked inbox attention", async () => {
    const { companyId, agentId } = await createCompany("BIB");
    const parentId = await insertIssue({ companyId, identifier: "BIB-1", title: "Blocked source", status: "blocked" });
    const blockerId = await insertIssue({
      companyId,
      identifier: "BIB-2",
      title: "Running leaf",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: blockerId, blockedIssueId: parentId });
    await activeRun({ companyId, agentId, issueId: blockerId });

    expect(await svc.list(companyId, { attention: "blocked" })).toEqual([]);
  });

  it("classifies assigned backlog and invalid review leaves for blocked inbox attention", async () => {
    const { companyId, agentId, pausedAgentId } = await createCompany("BIC");
    const backlogParentId = await insertIssue({ companyId, identifier: "BIC-1", title: "Blocked by parked work", status: "blocked" });
    const backlogLeafId = await insertIssue({
      companyId,
      identifier: "BIC-2",
      title: "Parked blocker",
      status: "backlog",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: backlogLeafId, blockedIssueId: backlogParentId });

    const reviewId = await insertIssue({
      companyId,
      identifier: "BIC-3",
      title: "Invalid review",
      status: "in_review",
      assigneeAgentId: agentId,
      executionState: {
        status: "pending",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: pausedAgentId },
        returnAssignee: null,
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });

    const rows = await svc.list(companyId, { attention: "blocked" });
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(backlogParentId)?.blockedInboxAttention).toMatchObject({
      reason: "blocked_by_assigned_backlog_issue",
      severity: "high",
      owner: { type: "agent", agentId },
      leafIssue: { id: backlogLeafId },
    });
    expect(byId.get(reviewId)?.blockedInboxAttention).toMatchObject({
      reason: "invalid_review_participant",
      severity: "critical",
      action: { label: "Repair review participant" },
    });
  });

  it("uses the deferred wake age from the database for blocked inbox liveness (AGE-7073)", async () => {
    const { companyId, agentId } = await createCompany("BIW");
    const freshParentId = await insertIssue({ companyId, identifier: "BIW-1", title: "Blocked by fresh wake", status: "blocked" });
    const freshLeafId = await insertIssue({
      companyId,
      identifier: "BIW-2",
      title: "Fresh deferred blocker",
      status: "backlog",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: freshLeafId, blockedIssueId: freshParentId });
    const staleParentId = await insertIssue({ companyId, identifier: "BIW-3", title: "Blocked by stale wake", status: "blocked" });
    const staleLeafId = await insertIssue({
      companyId,
      identifier: "BIW-4",
      title: "Stale deferred blocker",
      status: "backlog",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: staleLeafId, blockedIssueId: staleParentId });
    const now = Date.now();
    await db.insert(agentWakeupRequests).values([
      {
        companyId,
        agentId,
        source: "automation",
        reason: "issue_assigned",
        payload: { issueId: freshLeafId },
        status: "deferred_issue_execution",
        requestedAt: new Date(now - 60_000),
        createdAt: new Date(now - 60_000),
      },
      {
        companyId,
        agentId,
        source: "automation",
        reason: "issue_assigned",
        payload: { issueId: staleLeafId },
        status: "deferred_issue_execution",
        requestedAt: new Date(now - 11 * 60_000),
        createdAt: new Date(now - 11 * 60_000),
      },
    ]);

    const rows = await svc.list(companyId, { attention: "blocked" });
    const byId = new Map(rows.map((row) => [row.id, row]));

    // AGE-7106: a deferred wake without a live holder never covers the
    // chain, however recent it is, so the fresh orphan stays visible.
    expect(byId.has(freshParentId)).toBe(true);
    expect(byId.get(staleParentId)?.blockedInboxAttention).toMatchObject({
      reason: "blocked_by_assigned_backlog_issue",
      leafIssue: { id: staleLeafId },
    });
  });

  it("classifies recovery issues and missing successful-run dispositions", async () => {
    const { companyId, agentId } = await createCompany("BID");
    const sourceId = await insertIssue({ companyId, identifier: "BID-1", title: "Stopped source", status: "blocked" });
    const leafId = await insertIssue({ companyId, identifier: "BID-2", title: "Stopped leaf", status: "todo" });
    const recoveryId = await insertIssue({
      companyId,
      identifier: "BID-3",
      title: "Recovery issue",
      status: "todo",
      assigneeAgentId: agentId,
      originKind: "harness_liveness_escalation",
      originId: buildIssueGraphLivenessIncidentKey({
        companyId,
        issueId: sourceId,
        state: "blocked_by_unassigned_issue",
        blockerIssueId: leafId,
      }),
    });
    const handoffId = await insertIssue({
      companyId,
      identifier: "BID-4",
      title: "Needs disposition",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "system",
      action: "issue.successful_run_handoff_required",
      entityType: "issue",
      entityId: handoffId,
      agentId,
      details: { sourceRunId: randomUUID(), detectedProgressSummary: "Progress was made" },
    });

    const rows = await svc.list(companyId, { attention: "blocked" });
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(recoveryId)?.blockedInboxAttention).toMatchObject({
      state: "recovery_open",
      reason: "open_recovery_issue",
      sourceIssue: { id: sourceId },
      leafIssue: { id: leafId },
      recoveryIssue: { id: recoveryId },
    });
    expect(byId.get(handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
      owner: { type: "agent", agentId },
      action: { label: "Choose disposition" },
    });

    const handoffRunId = await activeRun({ companyId, agentId, issueId: handoffId, current: false });
    const liveRows = await svc.list(companyId, { attention: "blocked" });
    expect(liveRows.some((row) => row.id === handoffId)).toBe(false);

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, handoffRunId));
    const stoppedRows = await svc.list(companyId, { attention: "blocked" });
    expect(stoppedRows.find((row) => row.id === handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
    });

    const scheduledRetryRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: scheduledRetryRunId,
      companyId,
      agentId,
      status: "scheduled_retry",
      contextSnapshot: { taskId: handoffId },
      scheduledRetryAt: new Date(Date.now() + 60_000),
      scheduledRetryAttempt: 1,
    });
    const scheduledRows = await svc.list(companyId, { attention: "blocked" });
    expect(scheduledRows.some((row) => row.id === handoffId)).toBe(false);

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, scheduledRetryRunId));
    const exhaustedRows = await svc.list(companyId, { attention: "blocked" });
    expect(exhaustedRows.find((row) => row.id === handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
    });

    await db.insert(activityLog).values({
      companyId,
      actorType: "system",
      actorId: "system",
      action: "issue.successful_run_handoff_escalated",
      entityType: "issue",
      entityId: handoffId,
      agentId,
      details: { sourceRunId: randomUUID() },
    });
    const escalatedRows = await svc.list(companyId, { attention: "blocked" });
    expect(escalatedRows.find((row) => row.id === handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
    });

    const escalatedLiveRunId = await activeRun({ companyId, agentId, issueId: handoffId, current: false });
    const escalatedLiveRows = await svc.list(companyId, { attention: "blocked" });
    expect(escalatedLiveRows.some((row) => row.id === handoffId)).toBe(false);

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, escalatedLiveRunId));
    const escalatedStoppedRows = await svc.list(companyId, { attention: "blocked" });
    expect(escalatedStoppedRows.find((row) => row.id === handoffId)?.blockedInboxAttention).toMatchObject({
      state: "missing_disposition",
      reason: "missing_successful_run_disposition",
    });
  });

  it("applies assigneeAgentId='null' as an IS NULL filter on the blocked-inbox path", async () => {
    const { companyId, agentId } = await createCompany("BAN");
    const unassignedParentId = await insertIssue({
      companyId,
      identifier: "BAN-1",
      title: "Unassigned blocked parent",
      status: "blocked",
    });
    const unassignedLeafId = await insertIssue({
      companyId,
      identifier: "BAN-2",
      title: "Unassigned leaf",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: unassignedLeafId, blockedIssueId: unassignedParentId });

    const assignedParentId = await insertIssue({
      companyId,
      identifier: "BAN-3",
      title: "Assigned blocked parent",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    const assignedLeafId = await insertIssue({
      companyId,
      identifier: "BAN-4",
      title: "Unassigned leaf for assigned parent",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: assignedLeafId, blockedIssueId: assignedParentId });

    const rows = await svc.list(companyId, { attention: "blocked", assigneeAgentId: "null" });
    expect(rows.map((row) => row.id)).toEqual([unassignedParentId]);

    await expect(svc.count(companyId, { attention: "blocked", assigneeAgentId: "null" })).resolves.toBe(1);
  });

  it("applies a UUID assigneeAgentId filter on the blocked-inbox path", async () => {
    const { companyId, agentId } = await createCompany("BAU");
    const unassignedParentId = await insertIssue({
      companyId,
      identifier: "BAU-1",
      title: "Unassigned blocked parent",
      status: "blocked",
    });
    const unassignedLeafId = await insertIssue({
      companyId,
      identifier: "BAU-2",
      title: "Unassigned leaf",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: unassignedLeafId, blockedIssueId: unassignedParentId });

    const assignedParentId = await insertIssue({
      companyId,
      identifier: "BAU-3",
      title: "Assigned blocked parent",
      status: "blocked",
      assigneeAgentId: agentId,
    });
    const assignedLeafId = await insertIssue({
      companyId,
      identifier: "BAU-4",
      title: "Unassigned leaf for assigned parent",
      status: "todo",
    });
    await block({ companyId, blockerIssueId: assignedLeafId, blockedIssueId: assignedParentId });

    const rows = await svc.list(companyId, { attention: "blocked", assigneeAgentId: agentId });
    expect(rows.map((row) => row.id)).toEqual([assignedParentId]);

    await expect(svc.count(companyId, { attention: "blocked", assigneeAgentId: agentId })).resolves.toBe(1);
  });

  it("rejects malformed assigneeAgentId filter values on the blocked-inbox path", async () => {
    const { companyId } = await createCompany("BAM");
    await expect(
      svc.list(companyId, { attention: "blocked", assigneeAgentId: "not-a-uuid" }),
    ).rejects.toThrow(/assigneeAgentId/i);
    await expect(
      svc.count(companyId, { attention: "blocked", assigneeAgentId: "not-a-uuid" }),
    ).rejects.toThrow(/assigneeAgentId/i);
  });

  it("sets the terminal blocker object for a blocked issue without open blockers", async () => {
    const { companyId } = await createCompany("PBN");
    const rootId = await insertIssue({ companyId, identifier: "PBN-1", title: "Orphan blocked", status: "blocked" });

    const root = (await svc.list(companyId, { status: "blocked" })).find((issue) => issue.id === rootId);

    expect(root?.blockerAttention).toMatchObject({
      state: "needs_attention",
      reason: "attention_required",
      terminalBlockerIssueId: rootId,
      terminalBlocker: { id: rootId, identifier: "PBN-1", title: "Orphan blocked" },
    });
  });

  it("resolves the terminal blocker to the leaf of a chain deeper than the old depth cap, and a deep chain does not blank other chains", async () => {
    const { companyId, agentId } = await createCompany("PBD");
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      ids.push(
        await insertIssue({
          companyId,
          identifier: `PBD-${i + 1}`,
          title: `Link ${i + 1}`,
          status: i < 11 ? "blocked" : "todo",
          assigneeAgentId: i === 11 ? agentId : null,
        }),
      );
    }
    for (let i = 0; i < 11; i += 1) {
      await block({ companyId, blockerIssueId: ids[i + 1]!, blockedIssueId: ids[i]! });
    }
    const otherRootId = await insertIssue({ companyId, identifier: "PBD-100", title: "Other", status: "blocked" });
    const otherLeafId = await insertIssue({
      companyId,
      identifier: "PBD-101",
      title: "Other leaf",
      status: "todo",
      assigneeAgentId: agentId,
    });
    await block({ companyId, blockerIssueId: otherLeafId, blockedIssueId: otherRootId });

    const rows = await svc.list(companyId, { status: "blocked" });
    const deepRoot = rows.find((issue) => issue.id === ids[0]);
    const otherRoot = rows.find((issue) => issue.id === otherRootId);

    expect(deepRoot?.blockerAttention).toMatchObject({
      terminalBlockerIssueId: ids[11],
      terminalBlocker: { id: ids[11], identifier: "PBD-12" },
    });
    expect(otherRoot?.blockerAttention?.terminalBlockerIssueId).toBe(otherLeafId);
  });
});
