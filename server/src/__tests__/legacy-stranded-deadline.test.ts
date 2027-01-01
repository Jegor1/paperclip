import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { LEGACY_STRANDED_DEADLINE_MS, reconcileLegacyStrandedDeadline } from "../services/recovery/legacy-stranded-deadline.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const now = new Date("2026-12-24T10:00:00.000Z");

describeDb("legacy stranded recovery deadline", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-legacy-stranded-");
    db = createDb(tempDb.connectionString);
  }, 30_000);
  afterEach(async () => {
    await db.delete(issueRecoveryActions);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed(cause = "stranded_assigned_issue") {
    const companyId = randomUUID();
    const sourceAgentId = randomUUID();
    const leadId = randomUUID();
    const directionId = randomUUID();
    const issueId = randomUUID();
    const base = { companyId, status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} };
    await db.insert(companies).values({ id: companyId, name: "Company", issuePrefix: `T${randomUUID().slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ ...base, id: directionId, name: "Direction", role: "ceo" });
    await db.insert(agents).values({ ...base, id: leadId, name: "Lead", role: "cto", reportsTo: directionId });
    await db.insert(agents).values({ ...base, id: sourceAgentId, name: "Source", role: "engineer", reportsTo: leadId });
    const [issue] = await db.insert(issues).values({ id: issueId, companyId, title: "Source issue", status: "blocked", priority: "high", assigneeAgentId: sourceAgentId, issueNumber: 1, identifier: `T-${randomUUID().slice(0, 8)}` }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue", status: "active",
      ownerType: "agent", ownerAgentId: leadId, previousOwnerAgentId: sourceAgentId, returnOwnerAgentId: sourceAgentId,
      cause, fingerprint: `legacy:${issueId}`, evidence: { latestRunId: randomUUID(), latestRunErrorCode: "issue_reassigned" },
      nextAction: "Inspect the source run", wakePolicy: { type: "gap_owner" }, attemptCount: 1,
      maxAttempts: null, timeoutAt: null,
    }).returning();
    return { companyId, sourceAgentId, leadId, directionId, issue: issue!, action: action! };
  }

  const reload = async (id: string) => (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, id)))[0]!;

  for (const cause of ["stranded_assigned_issue", "retry_budget_spent_without_action"]) {
    it(`arms ${cause}, wakes the owner once, then escalates to the manager at the deadline`, async () => {
      const s = await seed(cause);
      const wakeOwner = vi.fn(async () => ({ id: randomUUID() }));
      const options = { now, isAgentInvokable: async () => true, wakeOwner };
      expect(await reconcileLegacyStrandedDeadline(db, s.action, s.issue, options)).toBe("woken");
      const armed = await reload(s.action.id);
      expect(armed.ownerAgentId).toBe(s.leadId);
      expect(armed.timeoutAt?.getTime()).toBe(now.getTime() + LEGACY_STRANDED_DEADLINE_MS);
      expect(armed.maxAttempts).toBe(3);
      expect(wakeOwner).toHaveBeenCalledWith(s.leadId, expect.objectContaining({ level: 0 }));
      expect(await reconcileLegacyStrandedDeadline(db, armed, s.issue, options)).toBe("skipped");
      expect(wakeOwner).toHaveBeenCalledTimes(1);

      const expiredAt = new Date(now.getTime() + LEGACY_STRANDED_DEADLINE_MS + 1);
      expect(await reconcileLegacyStrandedDeadline(db, await reload(s.action.id), s.issue, { ...options, now: expiredAt })).toBe("escalated");
      const escalated = await reload(s.action.id);
      expect(escalated.status).toBe("escalated");
      expect(escalated.ownerAgentId).toBe(s.directionId);
      expect(escalated.maxAttempts).toBe(3);
      expect(escalated.timeoutAt?.getTime()).toBe(expiredAt.getTime() + LEGACY_STRANDED_DEADLINE_MS);
      expect(wakeOwner).toHaveBeenCalledWith(s.directionId, expect.objectContaining({ level: 1 }));
      expect(await reconcileLegacyStrandedDeadline(db, escalated, s.issue, { ...options, now: expiredAt })).toBe("skipped");
      expect(wakeOwner).toHaveBeenCalledTimes(2);
      expect((await db.select().from(issues).where(eq(issues.id, s.issue.id)))[0]?.assigneeAgentId).toBe(s.sourceAgentId);
      expect(await db.select().from(activityLog).where(eq(activityLog.action, "issue.legacy_stranded_deadline_escalated"))).toHaveLength(1);
    });
  }

  it("retries a wake that was not admitted without extending the deadline", async () => {
    const s = await seed();
    const failed = vi.fn(async () => null);
    expect(await reconcileLegacyStrandedDeadline(db, s.action, s.issue, { now, isAgentInvokable: async () => true, wakeOwner: failed })).toBe("skipped");
    const armed = await reload(s.action.id);
    const admitted = vi.fn(async () => ({ id: randomUUID() }));
    expect(await reconcileLegacyStrandedDeadline(db, armed, s.issue, { now: new Date(now.getTime() + 60_000), isAgentInvokable: async () => true, wakeOwner: admitted })).toBe("woken");
    expect((await reload(s.action.id)).timeoutAt?.getTime()).toBe(now.getTime() + LEGACY_STRANDED_DEADLINE_MS);
  });

  it("routes an expired action to the board when the owner has no manager", async () => {
    const s = await seed();
    await db.update(agents).set({ reportsTo: null }).where(eq(agents.id, s.leadId));
    const wakeOwner = vi.fn(async () => ({ id: randomUUID() }));
    const options = { now, isAgentInvokable: async () => true, wakeOwner };
    await reconcileLegacyStrandedDeadline(db, s.action, s.issue, options);
    const expiredAt = new Date(now.getTime() + LEGACY_STRANDED_DEADLINE_MS + 1);
    expect(await reconcileLegacyStrandedDeadline(db, await reload(s.action.id), s.issue, { ...options, now: expiredAt })).toBe("escalated");
    expect(await reload(s.action.id)).toMatchObject({ status: "escalated", ownerType: "board", ownerAgentId: null, maxAttempts: 3 });
    expect(wakeOwner).toHaveBeenCalledTimes(1);
  });
});
