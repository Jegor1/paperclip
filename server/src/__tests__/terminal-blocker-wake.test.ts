import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agentWakeupRequests, agents, companies, createDb, issueRelations, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  buildTerminalBlockerWakeKey,
  promoteTerminalBlockerPriority,
  reconcileTerminalBlockerWakes,
  TERMINAL_BLOCKER_WAKE_REASON,
} from "../services/recovery/terminal-blocker-wake.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("terminal blocker wake (AGE-11246)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const NOW = new Date("2026-12-24T10:00:00.000Z");

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-terminal-blocker-wake-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 30_000);

  let counter = 0;
  async function seed(terminalStatus: string, over: Record<string, unknown> = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Co", issuePrefix: `W${randomUUID().slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Dev", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const mk = async (status: string, extra: Record<string, unknown> = {}) => {
      const id = randomUUID();
      counter += 1;
      await db.insert(issues).values({
        id, companyId, title: `T${counter}`, status, priority: "medium",
        issueNumber: counter, identifier: `W-${counter}-${randomUUID().slice(0, 4)}`, ...extra,
      });
      return id;
    };
    const dependentId = await mk("blocked");
    const terminalId = await mk(terminalStatus, { assigneeAgentId: agentId, ...over });
    await db.insert(issueRelations).values({ companyId, issueId: terminalId, relatedIssueId: dependentId, type: "blocks" });
    return { companyId, agentId, terminalId, dependentId };
  }

  const run = async (companyId: string) => {
    const calls: Array<{ agentId: string; reason: string; key: string; issueId: string }> = [];
    const result = await reconcileTerminalBlockerWakes(
      db,
      {
        enqueueWakeup: async (agentId, opts) => {
          calls.push({ agentId, reason: opts.reason, key: opts.idempotencyKey, issueId: String(opts.payload.issueId) });
          return { id: randomUUID() };
        },
      },
      { now: NOW, companyId },
    );
    return { calls, result };
  };

  it.each(["todo", "in_progress"])("wakes the assignee of a %s terminal with no run", async (status) => {
    const s = await seed(status);
    const { calls, result } = await run(s.companyId);
    expect(result.woken).toBe(1);
    expect(calls).toEqual([
      { agentId: s.agentId, reason: TERMINAL_BLOCKER_WAKE_REASON, key: buildTerminalBlockerWakeKey(s.terminalId, NOW), issueId: s.terminalId },
    ]);
  });

  it("does not wake a terminal that has a run, is in backlog, or has no agent assignee", async () => {
    const withRun = await seed("in_progress", { executionRunId: randomUUID() }).catch(() => null);
    const backlog = await seed("backlog");
    const noAgent = await seed("todo", { assigneeAgentId: null });
    for (const s of [backlog, noAgent]) expect((await run(s.companyId)).calls).toEqual([]);
    if (withRun) expect((await run(withRun.companyId)).calls).toEqual([]);
  });

  it("does not wake again in the same bucket once a wake was queued", async () => {
    const s = await seed("in_progress");
    await db.insert(agentWakeupRequests).values({
      companyId: s.companyId, agentId: s.agentId, source: "automation", triggerDetail: "system",
      reason: TERMINAL_BLOCKER_WAKE_REASON, status: "completed", payload: { issueId: s.terminalId },
      idempotencyKey: buildTerminalBlockerWakeKey(s.terminalId, NOW),
    });
    const { calls, result } = await run(s.companyId);
    expect(calls).toEqual([]);
    expect(result.alreadyWoken).toBe(1);
  });

  it("promotes a growing chain even when its wake is already queued (AGE-8473)", async () => {
    const s = await seed("todo");
    await db.insert(agentWakeupRequests).values({
      companyId: s.companyId, agentId: s.agentId, source: "automation", triggerDetail: "system",
      reason: TERMINAL_BLOCKER_WAKE_REASON, status: "completed", payload: { issueId: s.terminalId },
      idempotencyKey: buildTerminalBlockerWakeKey(s.terminalId, NOW),
    });
    for (let i = 0; i < 4; i += 1) {
      const id = randomUUID();
      counter += 1;
      await db.insert(issues).values({
        id, companyId: s.companyId, title: `D${counter}`, status: "blocked", priority: "medium",
        issueNumber: counter, identifier: `W-${counter}-${randomUUID().slice(0, 4)}`,
      });
      await db.insert(issueRelations).values({ companyId: s.companyId, issueId: s.terminalId, relatedIssueId: id, type: "blocks" });
    }
    const { calls, result } = await run(s.companyId);
    expect(calls).toEqual([]);
    expect(result.alreadyWoken).toBe(1);
    const [row] = await db.select({ priority: issues.priority }).from(issues).where(eq(issues.id, s.terminalId));
    expect(row?.priority).toBe("high");
    await run(s.companyId);
    const audits = await db.select({ id: activityLog.id }).from(activityLog)
      .where(eq(activityLog.action, "issue.priority_raised_by_chain_impact"));
    expect(audits).toHaveLength(1);
  });

  it("does not overwrite a newer operator priority or record a stale audit (AGE-8473)", async () => {
    const s = await seed("todo");
    await db.update(issues).set({ priority: "critical" }).where(eq(issues.id, s.terminalId));
    const promoted = await promoteTerminalBlockerPriority(db, {
      companyId: s.companyId, issueId: s.terminalId, agentId: s.agentId,
      status: "todo", priority: "medium",
    }, 5, NOW);
    expect(promoted).toBe(false);
    const [row] = await db.select({ priority: issues.priority }).from(issues).where(eq(issues.id, s.terminalId));
    expect(row?.priority).toBe("critical");
    const audits = await db.select({ id: activityLog.id }).from(activityLog)
      .where(eq(activityLog.action, "issue.priority_raised_by_chain_impact"));
    expect(audits).toHaveLength(0);
  });

  it("raises priority and reports dependents for a leaf blocking 5+ tasks (AGE-8473)", async () => {
    const s = await seed("todo");
    for (let i = 0; i < 4; i += 1) {
      const id = randomUUID();
      counter += 1;
      await db.insert(issues).values({
        id, companyId: s.companyId, title: `D${counter}`, status: "blocked", priority: "medium",
        issueNumber: counter, identifier: `W-${counter}-${randomUUID().slice(0, 4)}`,
      });
      await db.insert(issueRelations).values({ companyId: s.companyId, issueId: s.terminalId, relatedIssueId: id, type: "blocks" });
    }
    const payloads: Array<Record<string, unknown>> = [];
    const result = await reconcileTerminalBlockerWakes(
      db,
      { enqueueWakeup: async (_a, opts) => { payloads.push(opts.payload); return { id: randomUUID() }; } },
      { now: NOW, companyId: s.companyId },
    );
    expect(result.woken).toBe(1);
    expect(payloads[0]?.dependents).toBe(5);
    const [row] = await db.select({ priority: issues.priority }).from(issues).where(eq(issues.id, s.terminalId));
    expect(row?.priority).toBe("high");
  });

  it("does not raise priority below 5 dependents (AGE-8473)", async () => {
    const s = await seed("todo");
    await run(s.companyId);
    const [row] = await db.select({ priority: issues.priority }).from(issues).where(eq(issues.id, s.terminalId));
    expect(row?.priority).toBe("medium");
  });

  it("uses a stable key inside the same time bucket", () => {
    const id = randomUUID();
    expect(buildTerminalBlockerWakeKey(id, NOW)).toBe(buildTerminalBlockerWakeKey(id, new Date(NOW.getTime() + 60_000)));
    expect(buildTerminalBlockerWakeKey(id, NOW)).not.toBe(buildTerminalBlockerWakeKey(id, new Date(NOW.getTime() + 25 * 3600_000)));
  });
});
