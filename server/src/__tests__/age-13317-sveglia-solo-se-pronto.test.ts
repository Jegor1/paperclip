// AGE-13317: un risveglio si accoda solo quando il task è pronto per l'agente.
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issueComments, issueRelations,
  issueThreadInteractions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { reconcileTerminalBlockerWakes, TERMINAL_BLOCKER_WAKE_BUCKET_MS } from "../services/recovery/terminal-blocker-wake.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";

vi.mock("../adapters/index.js", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.js")>("../adapters/index.js");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, errorMessage: null, provider: "test", model: "test-model" })),
    })),
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("AGE-13317 sveglia solo se pronto", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-age-13317-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 90_000);
  afterAll(async () => { await tempDb?.cleanup(); });
  afterEach(async () => { await settle(); });

  async function settle() {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const active = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(sql`${heartbeatRuns.status} in ('queued', 'running')`);
      if (active.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function seed(status = "in_progress") {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), issueId = randomUUID();
    const prefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    for (const [id, name] of [[agentId, "Coder"], [otherAgentId, "Other"]] as const) {
      await db.insert(agents).values({ id, companyId, name, role: "engineer", status: "active", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    }
    await db.insert(issues).values({ id: issueId, companyId, title: "Task", status, priority: "medium",
      assigneeAgentId: agentId, issueNumber: 1, identifier: `${prefix}-1`, responsibleUserId: "local-board",
      createdByUserId: "local-board" });
    return { companyId, agentId, otherAgentId, issueId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const wake = (f: Fixture, reason: string, extra: { idempotencyKey?: string; commentId?: string } = {}) =>
    heartbeat.wakeup(f.agentId, {
      source: "automation", triggerDetail: "system", reason, payload: { issueId: f.issueId, ...(extra.commentId ? { commentId: extra.commentId } : {}) },
      idempotencyKey: extra.idempotencyKey, requestedByActorType: "system", requestedByActorId: "test",
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: reason, ...(extra.commentId ? { wakeCommentId: extra.commentId } : {}) },
    });
  const runs = (f: Fixture) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
  const wakes = (f: Fixture) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
  /** Run già avviati e conclusi, senza passare dall'adattatore. */
  async function pastRuns(f: Fixture, count: number) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    for (let i = 0; i < count; i += 1) {
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        // Due ore fa: fuori dalla pausa di issue-rewake-throttle, dentro le 24 ore.
        status: "succeeded", startedAt: new Date(Date.now() - 2 * 3_600_000), finishedAt: new Date(Date.now() - 2 * 3_600_000 + 1_000),
        createdAt: new Date(Date.now() - 2 * 3_600_000),
        contextSnapshot: { issueId: f.issueId, wakeStatusVersion: issue!.statusVersion } });
    }
  }
  async function comment(f: Fixture, authorAgentId: string) {
    const id = randomUUID();
    await db.insert(issueComments).values({ id, companyId: f.companyId, issueId: f.issueId, authorType: "agent",
      authorAgentId, body: "novità" });
    return id;
  }
  const escalations = (f: Fixture) => db.select().from(activityLog).where(and(
    eq(activityLog.companyId, f.companyId), eq(activityLog.action, "issue.no_progress_limit_reached")));

  it("non accoda nulla su un task chiuso, nemmeno una riga", async () => {
    const f = await seed("done");
    expect(await wake(f, "issue_continuation_needed")).toBeNull();
    expect(await runs(f)).toHaveLength(0);
    expect(await wakes(f)).toHaveLength(0);
  });

  it("non accoda se il task aspetta un'interazione di qualcun altro", async () => {
    const f = await seed();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee",
      createdByAgentId: f.agentId, payload: { version: 1, prompt: "Procedo?" } });
    expect(await wake(f, "issue_terminal_blocker_no_run")).toBeNull();
    expect(await runs(f)).toHaveLength(0);
  });

  it("un commento di un altro sveglia anche se il task aspetta qualcuno", async () => {
    const f = await seed();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee",
      createdByAgentId: f.agentId, payload: { version: 1, prompt: "Procedo?" } });
    const commentId = randomUUID();
    await db.insert(issueComments).values({ id: commentId, companyId: f.companyId, issueId: f.issueId, authorType: "user",
      authorUserId: "local-board", body: "novità" });
    expect(await wake(f, "issue_commented", { commentId })).not.toBeNull();
  });

  it("l'assegnazione sveglia", async () => {
    const f = await seed();
    expect(await wake(f, "issue_assigned")).not.toBeNull();
  });

  it("oltre 4 run senza progresso non accoda e segnala una volta sola", async () => {
    const f = await seed();
    await pastRuns(f, 4);
    expect(await wake(f, "issue_continuation_needed")).toBeNull();
    expect(await wake(f, "issue_blocker_stalled")).toBeNull();
    expect(await runs(f)).toHaveLength(4);
    expect(await escalations(f)).toHaveLength(1);
    const notices = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain("Direzione");
  });

  it("con 3 run sveglia ancora", async () => {
    const f = await seed();
    await pastRuns(f, 3);
    expect(await wake(f, "issue_continuation_needed")).not.toBeNull();
  });

  it("il commento di un altro o un cambio di stato azzerano il conto", async () => {
    const f = await seed();
    await pastRuns(f, 4);
    await comment(f, f.otherAgentId);
    expect(await wake(f, "issue_continuation_needed")).not.toBeNull();
    await settle();

    const g = await seed();
    await pastRuns(g, 4);
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, g.issueId));
    expect(await wake(g, "issue_continuation_needed")).not.toBeNull();
  });

  it("il proprio commento non è progresso", async () => {
    const f = await seed();
    await pastRuns(f, 4);
    await comment(f, f.agentId);
    expect(await wake(f, "issue_continuation_needed")).toBeNull();
  });

  it("il limite si configura nelle impostazioni di istanza", async () => {
    const f = await seed();
    const settings = instanceSettingsService(db);
    await settings.updateGeneral({ maxNoProgressRunsPerDay: 2 });
    try {
      await pastRuns(f, 2);
      expect(await wake(f, "issue_continuation_needed")).toBeNull();
    } finally {
      await settings.updateGeneral({ maxNoProgressRunsPerDay: 4 });
    }
  });

  it("«blocchi risolti» parte una volta sola per stato, anche se il run è stato annullato", async () => {
    const f = await seed("blocked");
    const blockerId = randomUUID();
    await db.insert(issues).values({ id: blockerId, companyId: f.companyId, title: "Blocco", status: "done",
      priority: "medium", issueNumber: 2, identifier: `B-${blockerId.slice(0, 8)}` });
    await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blockerId, relatedIssueId: f.issueId, type: "blocks" });
    const key = `issue_blockers_resolved:state:${f.issueId}:1:abc`;
    const first = await wake(f, "issue_blockers_resolved", { idempotencyKey: key });
    expect(first).not.toBeNull();
    await settle();
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, first!.id));
    await db.update(agentWakeupRequests).set({ status: "skipped" }).where(eq(agentWakeupRequests.runId, first!.id));
    expect(await wake(f, "issue_blockers_resolved", { idempotencyKey: key })).toBeNull();
    expect((await runs(f)).filter((run) => run.contextSnapshot?.wakeReason === "issue_blockers_resolved")).toHaveLength(1);
  });

  it("«blocchi risolti» non parte con un blocco ancora aperto", async () => {
    const f = await seed("blocked");
    const blockerId = randomUUID();
    await db.insert(issues).values({ id: blockerId, companyId: f.companyId, title: "Blocco", status: "todo",
      priority: "medium", issueNumber: 2, identifier: `B-${blockerId.slice(0, 8)}` });
    await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blockerId, relatedIssueId: f.issueId, type: "blocks" });
    expect(await wake(f, "issue_blockers_resolved")).toBeNull();
    expect(await runs(f)).toHaveLength(0);
  });

  it("il terminale senza run si sveglia una volta sola in 24 ore", async () => {
    const f = await seed("todo");
    expect(await wake(f, "issue_terminal_blocker_no_run", { idempotencyKey: `t:${f.issueId}:1` })).not.toBeNull();
    await settle();
    expect(await wake(f, "issue_terminal_blocker_no_run", { idempotencyKey: `t:${f.issueId}:2` })).toBeNull();
    expect((await runs(f)).filter((run) => run.contextSnapshot?.wakeReason === "issue_terminal_blocker_no_run")).toHaveLength(1);
  });

  it("un task fermato per lavoro senza persone non si riaccoda", async () => {
    const f = await seed("blocked");
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "system", actorId: "unattended-work-limit",
      action: "issue.unattended_work_limit_reached", entityType: "issue", entityId: f.issueId,
      details: { limit: "runs", windowHours: 24, runs: 100, tokens: 0 } });
    expect(await wake(f, "issue_blockers_resolved")).toBeNull();
    expect(await wake(f, "issue_blocker_claim_check")).toBeNull();
    expect(await runs(f)).toHaveLength(0);
    expect(await wakes(f)).toHaveLength(0);
  });

  it("il giro dei terminali salta chi ha già avuto un run senza progresso nelle 24 ore", async () => {
    expect(TERMINAL_BLOCKER_WAKE_BUCKET_MS).toBe(24 * 3_600_000);
    const f = await seed("todo");
    const dependentId = randomUUID();
    await db.insert(issues).values({ id: dependentId, companyId: f.companyId, title: "Fermo", status: "blocked",
      priority: "medium", issueNumber: 2, identifier: `D-${dependentId.slice(0, 8)}` });
    await db.insert(issueRelations).values({ companyId: f.companyId, issueId: f.issueId, relatedIssueId: dependentId,
      type: "blocks", createdAt: new Date(Date.now() - 48 * 3_600_000) });
    await pastRuns(f, 1);
    const calls: string[] = [];
    const sweep = () => reconcileTerminalBlockerWakes(db, { enqueueWakeup: async (agentId) => {
      calls.push(agentId);
      return { id: randomUUID() };
    } }, { companyId: f.companyId });
    expect((await sweep()).noProgressSkipped).toBe(1);
    expect(calls).toHaveLength(0);
    await comment(f, f.otherAgentId);
    expect((await sweep()).woken).toBe(1);
    expect(calls).toEqual([f.agentId]);
  });
});
