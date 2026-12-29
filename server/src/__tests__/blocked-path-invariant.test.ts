import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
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
  BLOCKED_ORPHAN_WAKE_QUEUED_ACTION,
  blockedOrphanRepairService,
  repairExitCode,
} from "../services/blocked-orphan-repair.ts";
import { issueService } from "../services/issues.ts";
import { logActivity } from "../services/activity-log.ts";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.ts";
import { registerBlockedOrphanRepairWork } from "../services/blocked-orphan-repair-work.ts";

const CONCRETE_ACTION = "Approvare la spesa del piano Pro nel portale fornitori e poi commentare qui";

describe("repairExitCode", () => {
  const base = { blockedTotal: 0, withPath: 0, withPathByKind: {}, orphans: [], wakesQueued: 0, wakesFailed: 0 };
  it("is 2 after --apply with owed wakes, whatever the output format", () => {
    expect(repairExitCode({ ...base, applied: true, pendingWakes: 3 })).toBe(2);
  });
  it("is 0 for a clean apply or a preview", () => {
    expect(repairExitCode({ ...base, applied: true, pendingWakes: 0 })).toBe(0);
    expect(repairExitCode({ ...base, applied: false, pendingWakes: 3 })).toBe(0);
  });
});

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
    await db.delete(agentWakeupRequests);
    await db.delete(issueComments);
    await db.delete(issueRecoveryActions);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(companyMemberships);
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

    it("rejects a structured reason whose owner does not exist in the company", async () => {
      const { companyId, agentId } = await seedCompany();
      const svc = issueService(db);
      await expect(svc.create(companyId, {
        title: "Responsabile fantasma", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: { agentId: randomUUID() }, action: CONCRETE_ACTION },
      })).rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
      await expect(svc.create(companyId, {
        title: "Utente non membro", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: { userId: "utente-estraneo" }, action: CONCRETE_ACTION },
      })).rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
      expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).toHaveLength(0);
    });

    it("rejects an owner agent of another company and an inactive member", async () => {
      const { companyId, agentId } = await seedCompany();
      const other = await seedCompany();
      await db.insert(companyMemberships).values({
        companyId, principalType: "user", principalId: "ex-membro", status: "suspended",
      });
      const svc = issueService(db);
      await expect(svc.create(companyId, {
        title: "Agente di altra azienda", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: { agentId: other.agentId }, action: CONCRETE_ACTION },
      })).rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
      await expect(svc.create(companyId, {
        title: "Membro sospeso", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: { userId: "ex-membro" }, action: CONCRETE_ACTION },
      })).rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
    });

    it("accepts an existing owner agent or an active member", async () => {
      const { companyId, agentId } = await seedCompany();
      await db.insert(companyMemberships).values({
        companyId, principalType: "user", principalId: "membro-attivo", status: "active",
      });
      const svc = issueService(db);
      const byAgent = await svc.create(companyId, {
        title: "Attende l'agente", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: { agentId }, action: CONCRETE_ACTION },
      });
      expect(byAgent.status).toBe("blocked");
      const byUser = await svc.create(companyId, {
        title: "Attende l'utente", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: { userId: "membro-attivo" }, action: CONCRETE_ACTION },
      });
      expect(byUser.status).toBe("blocked");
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

    it("rejects replacing the reason with one whose owner does not exist", async () => {
      const { companyId, agentId } = await seedCompany();
      const svc = issueService(db);
      const issue = await svc.create(companyId, {
        title: "Attende il board", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        unblockDescriptor: { owner: "board", action: CONCRETE_ACTION },
      });
      await expect(svc.update(issue.id, {
        unblockDescriptor: { owner: { agentId: randomUUID() }, action: CONCRETE_ACTION }, actorUserId: "local-board",
      })).rejects.toMatchObject({ status: 422, details: { code: "blocked_without_path" } });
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
    it("repairs an aged blocked task and queues its wake when its blocker is deleted", async () => {
      const { companyId, agentId, prefix } = await seedCompany();
      const blockerId = randomUUID();
      const blockedId = randomUUID();
      await db.insert(issues).values([
        { id: blockerId, companyId, identifier: `${prefix}-1`, issueNumber: 1, title: "Bloccatore A", status: "todo", priority: "medium" },
        { id: blockedId, companyId, identifier: `${prefix}-2`, issueNumber: 2, title: "Task B", status: "blocked", priority: "medium",
          assigneeAgentId: agentId, blockedTransitionAt: new Date(Date.now() - 4 * 60 * 60 * 1000) },
      ]);
      await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: blockedId, type: "blocks" });

      const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => { throw error; } });
      const reports: Array<{ orphans: Array<{ issueId: string }> }> = [];
      try {
        const worker = registerBlockedOrphanRepairWork(db, coordinator, queueHeartbeat(companyId), () => true, report => reports.push(report));
        await worker.ready;
        expect(reports).toHaveLength(1);
        expect(reports[0]?.orphans).toHaveLength(0);

        // The worker has just run; move its one-minute spacing past without waiting in real time.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(Date.now() + 61_000));
        expect(await issueService(db).remove(blockerId)).not.toBeNull();
        expect(await db.select().from(issueRelations).where(eq(issueRelations.relatedIssueId, blockedId))).toHaveLength(0);
        expect((await db.select({ status: issues.status }).from(issues).where(eq(issues.id, blockedId)))[0]?.status).toBe("blocked");

        // This is the same activity call made by DELETE /api/issues/:id after remove().
        await logActivity(db, { companyId, actorType: "user", actorId: "local-board", action: "issue.deleted",
          entityType: "issue", entityId: blockerId });

        await vi.waitFor(async () => {
          expect(reports).toHaveLength(2);
          expect(reports[1]?.orphans.map(orphan => orphan.issueId)).toEqual([blockedId]);
          expect((await db.select({ status: issues.status }).from(issues).where(eq(issues.id, blockedId)))[0]?.status).toBe("todo");
          const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, `blocked_orphan_repair:${blockedId}`));
          expect(wakes).toHaveLength(1);
          expect(wakes[0]).toMatchObject({ companyId, agentId, status: "queued" });
        }, { timeout: 10_000, interval: 25 });
      } finally {
        await coordinator.stop();
        vi.useRealTimers();
      }
    }, 20_000);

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
          return { id: randomUUID() };
        },
      };
    }

    /** Heartbeat whose wakeup throws or does not queue (null) until `heal()`. */
    function flakyHeartbeat(mode: "throw" | "null") {
      const calls: Array<{ agentId: string; opts: Record<string, any>; queued: boolean }> = [];
      let healthy = false;
      return {
        calls,
        heal: () => { healthy = true; },
        wakeup: async (agentId: string, opts: Record<string, any>) => {
          calls.push({ agentId, opts, queued: healthy });
          if (healthy) return { id: randomUUID() };
          if (mode === "throw") throw new Error("wake queue down");
          return null;
        },
      };
    }

    /**
     * Heartbeat that writes the wake request row like the real queue does
     * (one row per call, keyed by the idempotency key, no unique index).
     * `crashAfterQueue` simulates the process dying right after the wake
     * was queued and before the repair could write its marker.
     */
    function queueHeartbeat(companyId: string, opts: { crashAfterQueue?: boolean; delayMs?: number } = {}) {
      const state = { crashAfterQueue: opts.crashAfterQueue ?? false };
      return {
        state,
        wakeup: async (agentId: string, wake: Record<string, any>) => {
          if (opts.delayMs) await new Promise((resolve) => setTimeout(resolve, opts.delayMs));
          const [row] = await db.insert(agentWakeupRequests).values({
            companyId, agentId, source: wake.source ?? "assignment", reason: wake.reason ?? null,
            payload: wake.payload ?? null, status: "queued", idempotencyKey: wake.idempotencyKey ?? null,
          }).returning({ id: agentWakeupRequests.id });
          if (state.crashAfterQueue) throw new Error("process interrupted after queueing the wake");
          return row;
        },
      };
    }

    async function wakeRowsByIssue(companyId: string) {
      const rows = await db.select({ key: agentWakeupRequests.idempotencyKey }).from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyId));
      const counts = new Map<string, number>();
      for (const r of rows) {
        const issueId = (r.key ?? "").replace("blocked_orphan_repair:", "");
        counts.set(issueId, (counts.get(issueId) ?? 0) + 1);
      }
      return counts;
    }

    it("does not wake twice after an interruption between the queued wake and its marker", async () => {
      const { companyId, ids } = await seedOrphans();
      const agentOrphans = [ids.orphanA, ids.orphanB, ids.orphanOther, ids.orphanVague, ids.orphanClosedBlocker];
      const heartbeat = queueHeartbeat(companyId, { crashAfterQueue: true });
      const repair = blockedOrphanRepairService(db, { heartbeat });

      const first = await repair.apply({ companyId });
      expect(first.orphans).toHaveLength(6);
      expect(first.pendingWakes).toBe(5);
      // The runs of those wakes finish before anyone retries.
      await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.companyId, companyId));

      heartbeat.state.crashAfterQueue = false;
      const second = await repair.apply({ companyId });
      expect(second.pendingWakes).toBe(0);
      expect(second.wakesQueued).toBe(5);
      const third = await repair.apply({ companyId });
      expect(third.wakesQueued).toBe(0);

      const counts = await wakeRowsByIssue(companyId);
      expect([...counts.keys()].sort()).toEqual([...agentOrphans].sort());
      expect([...counts.values()].every((n) => n === 1)).toBe(true);
      const markers = await db.select().from(activityLog).where(and(
        eq(activityLog.companyId, companyId), eq(activityLog.action, BLOCKED_ORPHAN_WAKE_QUEUED_ACTION),
      ));
      expect(markers).toHaveLength(5);
    });

    it("queues one wake per task when two --apply run concurrently", async () => {
      const { companyId, ids } = await seedOrphans();
      const agentOrphans = [ids.orphanA, ids.orphanB, ids.orphanOther, ids.orphanVague, ids.orphanClosedBlocker];
      const repairA = blockedOrphanRepairService(db, { heartbeat: queueHeartbeat(companyId, { delayMs: 30 }) });
      const repairB = blockedOrphanRepairService(db, { heartbeat: queueHeartbeat(companyId, { delayMs: 30 }) });

      const [a, b] = await Promise.all([repairA.apply({ companyId }), repairB.apply({ companyId })]);
      expect(a.orphans.length + b.orphans.length).toBe(6);
      expect(a.wakesQueued + b.wakesQueued).toBe(5);
      expect(a.pendingWakes + b.pendingWakes).toBe(0);

      const counts = await wakeRowsByIssue(companyId);
      expect([...counts.keys()].sort()).toEqual([...agentOrphans].sort());
      expect([...counts.values()].every((n) => n === 1)).toBe(true);
      const markers = await db.select().from(activityLog).where(and(
        eq(activityLog.companyId, companyId), eq(activityLog.action, BLOCKED_ORPHAN_WAKE_QUEUED_ACTION),
      ));
      expect(markers).toHaveLength(5);
    });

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
      expect(first.wakesQueued).toBe(5);
      expect(first.pendingWakes).toBe(0);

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

    for (const mode of ["throw", "null"] as const) {
      it(`retries a wake that ${mode === "throw" ? "threw" : "was not queued"} on the next run: exactly one queued wake per task`, async () => {
        const { companyId, ids } = await seedOrphans();
        const heartbeat = flakyHeartbeat(mode);
        const repair = blockedOrphanRepairService(db, { heartbeat });
        const agentOrphans = [ids.orphanA, ids.orphanB, ids.orphanOther, ids.orphanVague, ids.orphanClosedBlocker];

        const first = await repair.apply({ companyId });
        expect(first.orphans).toHaveLength(6);
        expect(first.wakesQueued).toBe(0);
        expect(first.wakesFailed).toBe(5);
        expect(first.pendingWakes).toBe(5);
        const statusOf = async (id: string) =>
          (await db.select({ status: issues.status }).from(issues).where(eq(issues.id, id)))[0]?.status;
        for (const id of agentOrphans) expect(await statusOf(id)).toBe("todo");

        const preview = await repair.preview({ companyId });
        expect(preview.orphans).toHaveLength(0);
        expect(preview.pendingWakes).toBe(5);

        heartbeat.heal();
        const second = await repair.apply({ companyId });
        expect(second.orphans).toHaveLength(0);
        expect(second.wakesQueued).toBe(5);
        expect(second.pendingWakes).toBe(0);

        const third = await repair.apply({ companyId });
        expect(third.wakesQueued).toBe(0);
        expect(third.pendingWakes).toBe(0);

        const queued = heartbeat.calls.filter((c) => c.queued);
        expect(queued).toHaveLength(5);
        expect(queued.map((c) => c.opts.payload.issueId).sort()).toEqual([...agentOrphans].sort());
        expect(heartbeat.calls).toHaveLength(10);
      });
    }
  });
});
