import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { isStructuredUnblockDescriptor } from "../services/blocked-path.ts";
import {
  BLOCKED_ORPHAN_REPAIR_ACTION,
  blockedOrphanRepairService,
} from "../services/blocked-orphan-repair.ts";
import { issueService } from "../services/issues.ts";

const CONCRETE_ACTION = "Approvare la spesa del piano Pro nel portale fornitori e poi commentare qui";

describe("isStructuredUnblockDescriptor", () => {
  it("accepts an owner with a concrete action", () => {
    expect(isStructuredUnblockDescriptor({ owner: "board", action: CONCRETE_ACTION })).toBe(true);
    expect(isStructuredUnblockDescriptor({ owner: { agentId: randomUUID() }, action: CONCRETE_ACTION })).toBe(true);
    expect(isStructuredUnblockDescriptor({ owner: { userId: "local-board" }, action: CONCRETE_ACTION })).toBe(true);
  });

  it("rejects vague or missing reasons", () => {
    expect(isStructuredUnblockDescriptor(null)).toBe(false);
    expect(isStructuredUnblockDescriptor({ owner: "board", action: "in attesa" })).toBe(false);
    expect(isStructuredUnblockDescriptor({ owner: "board", action: "Waiting..." })).toBe(false);
    expect(isStructuredUnblockDescriptor({ owner: "board", action: "TBD" })).toBe(false);
    expect(isStructuredUnblockDescriptor({ owner: "board", action: "bloccato in attesa di risposta" })).toBe(false);
    expect(isStructuredUnblockDescriptor({ owner: { agentId: "" }, action: CONCRETE_ACTION })).toBe(false);
    expect(isStructuredUnblockDescriptor({ action: CONCRETE_ACTION })).toBe(false);
  });
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_BLOCKED_PATH_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("blocked path invariant and orphan repair", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-blocked-path-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRecoveryActions);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const prefix = `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Dev", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    return { companyId, agentId, prefix };
  }

  describe("create", () => {
    it("rejects a task created directly in blocked without a path", async () => {
      const { companyId, agentId } = await seedCompany();
      await expect(issueService(db).create(companyId, {
        title: "Fermo senza motivo", status: "blocked", priority: "medium",
        description: "## Verifica\n- PROVA: il task resta fermo solo con un percorso",
        assigneeAgentId: agentId, createdByAgentId: agentId,
      })).rejects.toMatchObject({
        status: 422,
        message: expect.stringContaining("blocked"),
        details: { code: "blocked_without_path" },
      });
      expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    });

    it("rejects a vague textual reason as the only path", async () => {
      const { companyId, agentId } = await seedCompany();
      await expect(issueService(db).create(companyId, {
        title: "Fermo vago", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: "board", action: "in attesa" },
      })).rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
    });

    it("accepts blocked with an unresolved blocker or a structured reason", async () => {
      const { companyId, agentId } = await seedCompany();
      const svc = issueService(db);
      const blocker = await svc.create(companyId, { title: "Prerequisito", status: "todo", priority: "medium", assigneeAgentId: agentId });
      const withBlocker = await svc.create(companyId, {
        title: "Dipendente", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        blockedByIssueIds: [blocker.id],
      });
      expect(withBlocker.status).toBe("blocked");
      const withReason = await svc.create(companyId, {
        title: "Attende il board", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: "board", action: CONCRETE_ACTION },
      });
      expect(withReason.status).toBe("blocked");
    });
  });

  describe("update", () => {
    it("rejects removing the last blocker while the task stays blocked, even if already blocked", async () => {
      const { companyId, agentId } = await seedCompany();
      const svc = issueService(db);
      const blocker = await svc.create(companyId, { title: "Prerequisito", status: "todo", priority: "medium", assigneeAgentId: agentId });
      const dependent = await svc.create(companyId, {
        title: "Dipendente", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        blockedByIssueIds: [blocker.id],
      });
      await expect(svc.update(dependent.id, { blockedByIssueIds: [], actorAgentId: agentId }))
        .rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
      const relations = await db.select().from(issueRelations).where(eq(issueRelations.relatedIssueId, dependent.id));
      expect(relations).toHaveLength(1);
    });

    it("rejects clearing the structured reason while the task stays blocked", async () => {
      const { companyId, agentId } = await seedCompany();
      const svc = issueService(db);
      const issue = await svc.create(companyId, {
        title: "Attende il board", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: "board", action: CONCRETE_ACTION },
      });
      await expect(svc.update(issue.id, { unblockDescriptor: null, actorUserId: "local-board" }))
        .rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
      await expect(svc.update(issue.id, {
        unblockDescriptor: { owner: "board", action: "attesa" }, actorUserId: "local-board",
      })).rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
    });

    it("rejects entering blocked without a path", async () => {
      const { companyId, agentId } = await seedCompany();
      const svc = issueService(db);
      const issue = await svc.create(companyId, { title: "Lavoro", status: "todo", priority: "medium", assigneeAgentId: agentId });
      await expect(svc.update(issue.id, { status: "blocked", actorAgentId: agentId }))
        .rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
    });

    it("allows removing blockers when the same request leaves blocked", async () => {
      const { companyId, agentId } = await seedCompany();
      const svc = issueService(db);
      const blocker = await svc.create(companyId, { title: "Prerequisito", status: "todo", priority: "medium", assigneeAgentId: agentId });
      const dependent = await svc.create(companyId, {
        title: "Dipendente", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        blockedByIssueIds: [blocker.id],
      });
      const updated = await svc.update(dependent.id, { blockedByIssueIds: [], status: "todo", actorAgentId: agentId });
      expect(updated?.status).toBe("todo");
    });

    it("does not reject unrelated edits of an already blocked task", async () => {
      const { companyId, agentId } = await seedCompany();
      const svc = issueService(db);
      const issue = await svc.create(companyId, {
        title: "Attende il board", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: "board", action: CONCRETE_ACTION },
      });
      const updated = await svc.update(issue.id, { title: "Attende il board · rinominato", actorUserId: "local-board" });
      expect(updated?.status).toBe("blocked");
    });
  });

  describe("orphan repair", () => {
    async function seedOrphans() {
      const { companyId, agentId, prefix } = await seedCompany();
      const otherAgentId = randomUUID();
      await db.insert(agents).values({
        id: otherAgentId, companyId, name: "Dev2", role: "engineer", status: "active",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
      const ids = {
        orphanA: randomUUID(), orphanB: randomUUID(), orphanOther: randomUUID(), orphanUnassigned: randomUUID(),
        orphanVague: randomUUID(), closedBlocker: randomUUID(), orphanClosedBlocker: randomUUID(),
        openBlocker: randomUUID(), withOpenBlocker: randomUUID(), withDescriptor: randomUUID(), withRecovery: randomUUID(),
      };
      let n = 0;
      const row = (id: string, title: string, extra: Record<string, unknown>) => ({
        id, companyId, identifier: `${prefix}-${++n}`, issueNumber: n, title, priority: "medium", ...extra,
      });
      await db.insert(issues).values([
        row(ids.orphanA, "Orfano A", { status: "blocked", assigneeAgentId: agentId }),
        row(ids.orphanB, "Orfano B", { status: "blocked", assigneeAgentId: agentId }),
        row(ids.orphanOther, "Orfano altro agente", { status: "blocked", assigneeAgentId: otherAgentId }),
        row(ids.orphanUnassigned, "Orfano senza assegnatario", { status: "blocked" }),
        row(ids.orphanVague, "Orfano con motivo vago", {
          status: "blocked", assigneeAgentId: agentId, unblockDescriptor: { owner: "board", action: "in attesa" },
        }),
        row(ids.closedBlocker, "Bloccatore chiuso", { status: "done" }),
        row(ids.orphanClosedBlocker, "Orfano con bloccatore chiuso", { status: "blocked", assigneeAgentId: agentId }),
        row(ids.openBlocker, "Bloccatore aperto", { status: "todo", assigneeAgentId: agentId }),
        row(ids.withOpenBlocker, "Con bloccatore aperto", { status: "blocked", assigneeAgentId: agentId }),
        row(ids.withDescriptor, "Con descriptor (come AGE-8317)", {
          status: "blocked", assigneeAgentId: agentId, unblockDescriptor: { owner: "board", action: CONCRETE_ACTION },
        }),
        row(ids.withRecovery, "Con recovery del board", { status: "blocked", assigneeAgentId: agentId }),
      ]);
      await db.insert(issueRelations).values([
        { companyId, issueId: ids.closedBlocker, relatedIssueId: ids.orphanClosedBlocker, type: "blocks" },
        { companyId, issueId: ids.openBlocker, relatedIssueId: ids.withOpenBlocker, type: "blocks" },
      ]);
      await db.insert(issueRecoveryActions).values({
        companyId, sourceIssueId: ids.withRecovery, kind: "active_run_watchdog", status: "escalated",
        ownerType: "board", cause: "test", fingerprint: randomUUID(), nextAction: "Decidere se riprendere",
      });
      return { companyId, agentId, otherAgentId, ids };
    }

    function fakeHeartbeat() {
      const calls: Array<{ agentId: string; opts: Record<string, any> }> = [];
      return {
        calls,
        wakeup: async (agentId: string, opts: Record<string, any>) => {
          calls.push({ agentId, opts });
          return null;
        },
      };
    }

    it("previews orphans without writing", async () => {
      const { companyId, ids } = await seedOrphans();
      const heartbeat = fakeHeartbeat();
      const report = await blockedOrphanRepairService(db, { heartbeat }).preview({ companyId });
      expect(report.applied).toBe(false);
      expect(report.orphans.map((o) => o.issueId).sort()).toEqual([
        ids.orphanA, ids.orphanB, ids.orphanOther, ids.orphanUnassigned, ids.orphanVague, ids.orphanClosedBlocker,
      ].sort());
      expect(report.blockedTotal).toBe(9);
      expect(report.withPath).toBe(3);
      expect(heartbeat.calls).toHaveLength(0);
      const stillBlocked = await db.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.status, "blocked")));
      expect(stillBlocked).toHaveLength(9);
    });

    it("moves orphans to todo with audit and one wake per task to the assignee; idempotent", async () => {
      const { companyId, agentId, otherAgentId, ids } = await seedOrphans();
      const heartbeat = fakeHeartbeat();
      const repair = blockedOrphanRepairService(db, { heartbeat });
      const first = await repair.apply({ companyId });
      expect(first.applied).toBe(true);
      expect(first.orphans).toHaveLength(6);

      const statusOf = async (id: string) =>
        (await db.select({ status: issues.status }).from(issues).where(eq(issues.id, id)))[0]?.status;
      for (const id of [ids.orphanA, ids.orphanB, ids.orphanOther, ids.orphanUnassigned, ids.orphanVague, ids.orphanClosedBlocker]) {
        expect(await statusOf(id)).toBe("todo");
      }
      for (const id of [ids.withOpenBlocker, ids.withDescriptor, ids.withRecovery]) {
        expect(await statusOf(id)).toBe("blocked");
      }
      const descriptor = (await db.select({ d: issues.unblockDescriptor }).from(issues).where(eq(issues.id, ids.withDescriptor)))[0]?.d;
      expect(descriptor).toEqual({ owner: "board", action: CONCRETE_ACTION });

      // One wake per repaired agent-assigned task, none for the unassigned one.
      expect(heartbeat.calls).toHaveLength(5);
      const wakeIssueIds = heartbeat.calls.map((c) => c.opts.payload.issueId);
      expect(new Set(wakeIssueIds).size).toBe(5);
      expect(heartbeat.calls.filter((c) => c.agentId === otherAgentId)).toHaveLength(1);
      expect(heartbeat.calls.filter((c) => c.agentId === agentId)).toHaveLength(4);
      expect(heartbeat.calls.every((c) => typeof c.opts.idempotencyKey === "string")).toBe(true);

      const audit = await db.select().from(activityLog).where(eq(activityLog.action, BLOCKED_ORPHAN_REPAIR_ACTION));
      expect(audit).toHaveLength(6);
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, ids.orphanA));
      expect(comments.some((c) => c.body.includes("AGE-8414"))).toBe(true);

      const second = await repair.apply({ companyId });
      expect(second.orphans).toHaveLength(0);
      expect(heartbeat.calls).toHaveLength(5);
      expect(await db.select().from(activityLog).where(eq(activityLog.action, BLOCKED_ORPHAN_REPAIR_ACTION))).toHaveLength(6);
    });
  });
});
