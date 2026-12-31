import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  issueComments,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import {
  BACKLOG_BLOCKER_MIGRATION_ACTION,
  backlogBlockerMigrationService,
  classifyBacklogBlocker,
  parseReminderDueAt,
  resolveMonitorNextCheckAt,
} from "../services/backlog-blocker-migration.ts";

describe("backlog blocker migration helpers", () => {
  it("classifies human requests apart from reminders", () => {
    expect(classifyBacklogBlocker({ title: "Per Jegor · collegare GA4", assigneeUserId: null })).toBe("human_request");
    expect(classifyBacklogBlocker({ title: "Da approvare: spesa", assigneeUserId: null })).toBe("human_request");
    expect(classifyBacklogBlocker({ title: "Qualsiasi", assigneeUserId: "user-1" })).toBe("human_request");
    expect(classifyBacklogBlocker({ title: "Promemoria 2026-12-05 · build", assigneeUserId: null })).toBe("convert");
    expect(classifyBacklogBlocker({ title: "[Promemoria] ricontrollare deploy", assigneeUserId: null })).toBe("convert");
  });

  it("does not treat a generic backlog blocker as a reminder", () => {
    expect(classifyBacklogBlocker({ title: "Prerequisito vero", assigneeUserId: null })).toBe("unclassified");
    expect(classifyBacklogBlocker({ title: "Migrazione schema 2026-12-05", assigneeUserId: null })).toBe("unclassified");
    expect(classifyBacklogBlocker({ title: "Implementare promemoria automatici per email", assigneeUserId: null })).toBe("unclassified");
    expect(classifyBacklogBlocker({ title: "Reminder service 2026-12-05 refactor", assigneeUserId: null })).toBe("unclassified");
    expect(classifyBacklogBlocker({ title: "Promemoria automatici da implementare", assigneeUserId: null })).toBe("unclassified");
  });

  it("reads reminder date and time as Europe/Rome", () => {
    expect(parseReminderDueAt("Promemoria 2026-12-05 · avviare build QA alle 12:45")?.toISOString())
      .toBe("2026-12-05T11:45:00.000Z");
    expect(parseReminderDueAt("Promemoria 2026-07-01")?.toISOString()).toBe("2026-07-01T07:00:00.000Z");
    expect(parseReminderDueAt("Senza data")).toBeNull();
  });

  it("wakes now when at least one reminder is already due, even if another is in the future", () => {
    const now = new Date("2026-12-07T09:00:00.000Z");
    const pastAndFuture = resolveMonitorNextCheckAt([
      { title: "Promemoria 2026-12-05 · build", monitorNextCheckAt: null },
      { title: "Promemoria 2026-12-10 · rilascio", monitorNextCheckAt: null },
    ], now);
    expect(pastAndFuture.toISOString()).toBe("2026-12-07T09:02:00.000Z");
    const undatedAndFuture = resolveMonitorNextCheckAt([
      { title: "Senza data", monitorNextCheckAt: null },
      { title: "Promemoria 2026-12-10 · rilascio", monitorNextCheckAt: null },
    ], now);
    expect(undatedAndFuture.toISOString()).toBe("2026-12-07T09:02:00.000Z");
    const futureOnly = resolveMonitorNextCheckAt([
      { title: "Promemoria 2026-12-12 · altro", monitorNextCheckAt: null },
      { title: "Promemoria 2026-12-10 · rilascio", monitorNextCheckAt: null },
    ], now);
    expect(futureOnly.toISOString()).toBe("2026-12-10T08:00:00.000Z");
  });
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_BACKLOG_BLOCKER_MIGRATION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

// Su agenzia un task nuovo senza «## Verifica» non passa a «in lavorazione» (AGE-5163): i task di prova la hanno.
const VERIFICA = "Task di prova.\n\n## Verifica\n- la migrazione lascia il task coerente";

describeEmbeddedPostgres("backlogBlockerMigrationService", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-backlog-blocker-migration-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueComments);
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

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const prefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Dev", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const ids = {
      reminder: randomUUID(),
      jegor: randomUUID(),
      realWork: randomUUID(),
      blockedByReminder: randomUUID(),
      blockedByJegor: randomUUID(),
      blockedByBoth: randomUUID(),
      untouched: randomUUID(),
      unowned: randomUUID(),
      generic: randomUUID(),
      blockedByGeneric: randomUUID(),
    };
    await db.insert(issues).values([
      { id: ids.reminder, companyId, identifier: `${prefix}-1`, issueNumber: 1, title: "Promemoria 2026-12-05 · avviare build QA alle 12:45", status: "backlog", priority: "medium", description: VERIFICA },
      { id: ids.jegor, companyId, identifier: `${prefix}-2`, issueNumber: 2, title: "Per Jegor · collegare GA4", status: "backlog", priority: "medium", description: VERIFICA },
      { id: ids.realWork, companyId, identifier: `${prefix}-3`, issueNumber: 3, title: "Prerequisito vero", status: "todo", priority: "medium", description: VERIFICA, assigneeAgentId: agentId },
      { id: ids.blockedByReminder, companyId, identifier: `${prefix}-4`, issueNumber: 4, title: "Build QA", status: "blocked", priority: "medium", description: VERIFICA, assigneeAgentId: agentId },
      { id: ids.blockedByJegor, companyId, identifier: `${prefix}-5`, issueNumber: 5, title: "Dashboard", status: "blocked", priority: "medium", description: VERIFICA, assigneeAgentId: agentId },
      { id: ids.blockedByBoth, companyId, identifier: `${prefix}-6`, issueNumber: 6, title: "Doppio blocco", status: "blocked", priority: "medium", description: VERIFICA, assigneeAgentId: agentId },
      { id: ids.untouched, companyId, identifier: `${prefix}-7`, issueNumber: 7, title: "Bloccato da lavoro vero", status: "blocked", priority: "medium", description: VERIFICA, assigneeAgentId: agentId },
      { id: ids.unowned, companyId, identifier: `${prefix}-8`, issueNumber: 8, title: "Senza agente", status: "blocked", priority: "medium", description: VERIFICA },
      { id: ids.generic, companyId, identifier: `${prefix}-9`, issueNumber: 9, title: "Implementare promemoria automatici per email", status: "backlog", priority: "medium", description: VERIFICA },
      { id: ids.blockedByGeneric, companyId, identifier: `${prefix}-10`, issueNumber: 10, title: "Dipende da prerequisito", status: "blocked", priority: "medium", description: VERIFICA, assigneeAgentId: agentId },
    ]);
    await db.insert(issueRelations).values([
      { companyId, issueId: ids.reminder, relatedIssueId: ids.blockedByReminder, type: "blocks" },
      { companyId, issueId: ids.jegor, relatedIssueId: ids.blockedByJegor, type: "blocks" },
      { companyId, issueId: ids.reminder, relatedIssueId: ids.blockedByBoth, type: "blocks" },
      { companyId, issueId: ids.realWork, relatedIssueId: ids.blockedByBoth, type: "blocks" },
      { companyId, issueId: ids.realWork, relatedIssueId: ids.untouched, type: "blocks" },
      { companyId, issueId: ids.reminder, relatedIssueId: ids.unowned, type: "blocks" },
      { companyId, issueId: ids.generic, relatedIssueId: ids.blockedByGeneric, type: "blocks" },
    ]);
    return { companyId, agentId, ids };
  }

  async function snapshot() {
    const relationRows = await db.select({ issueId: issueRelations.issueId, relatedIssueId: issueRelations.relatedIssueId }).from(issueRelations);
    const issueRows = await db.select({
      id: issues.id, status: issues.status, monitorNextCheckAt: issues.monitorNextCheckAt, executionPolicy: issues.executionPolicy,
    }).from(issues);
    const comments = await db.select({ id: issueComments.id }).from(issueComments);
    const audit = await db.select({ id: activityLog.id }).from(activityLog).where(eq(activityLog.action, BACKLOG_BLOCKER_MIGRATION_ACTION));
    const sortKey = (value: unknown) => JSON.stringify(value);
    return {
      relations: relationRows.map(sortKey).sort(),
      issues: issueRows.map(sortKey).sort(),
      comments: comments.length,
      audit: audit.length,
    };
  }

  it("previews without writing anything", async () => {
    const { ids } = await seed();
    const before = await snapshot();
    const now = new Date("2026-12-07T09:00:00.000Z");

    const report = await backlogBlockerMigrationService(db).preview({ now });

    expect(report.applied).toBe(false);
    expect(report.plan.map((item) => item.blockedIssueId).sort()).toEqual([ids.blockedByReminder, ids.blockedByBoth].sort());
    expect(report.humanRequests.map((entry) => entry.blockedIssueId)).toEqual([ids.blockedByJegor]);
    const resume = report.plan.find((item) => item.blockedIssueId === ids.blockedByReminder)!;
    expect(resume).toMatchObject({ fromStatus: "blocked", toStatus: "in_progress", monitorNextCheckAt: "2026-12-07T09:02:00.000Z" });
    const stays = report.plan.find((item) => item.blockedIssueId === ids.blockedByBoth)!;
    expect(stays).toMatchObject({ fromStatus: "blocked", toStatus: "blocked", monitorNextCheckAt: null });
    expect(report.skipped.map((item) => item.blockedIssueId)).toEqual([ids.unowned]);
    expect(report.skipped[0]!.reason).toContain("no agent assignee");
    expect(report.unclassified.map((entry) => entry.blockedIssueId)).toEqual([ids.blockedByGeneric]);
    expect(report.plan.some((item) => item.blockedIssueId === ids.blockedByGeneric)).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it("leaves a generic backlog blocker untouched across two applies", async () => {
    const { ids } = await seed();
    const svc = backlogBlockerMigrationService(db);
    const readGeneric = async () => {
      const row = await db.select().from(issues).where(eq(issues.id, ids.blockedByGeneric)).then((rows) => rows[0]!);
      const relation = await db.select().from(issueRelations)
        .where(and(eq(issueRelations.issueId, ids.generic), eq(issueRelations.relatedIssueId, ids.blockedByGeneric)));
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, ids.blockedByGeneric));
      const audit = await db.select().from(activityLog)
        .where(and(eq(activityLog.action, BACKLOG_BLOCKER_MIGRATION_ACTION), eq(activityLog.entityId, ids.blockedByGeneric)));
      return {
        status: row.status,
        monitorNextCheckAt: row.monitorNextCheckAt,
        executionPolicy: row.executionPolicy,
        relations: relation.length,
        comments: comments.length,
        audit: audit.length,
      };
    };
    const before = await readGeneric();
    expect(before).toMatchObject({ status: "blocked", monitorNextCheckAt: null, relations: 1, comments: 0, audit: 0 });

    const first = await svc.apply({ now: new Date() });
    expect(first.unclassified.map((entry) => entry.blockedIssueId)).toEqual([ids.blockedByGeneric]);
    expect(await readGeneric()).toEqual(before);

    const second = await svc.apply({ now: new Date(Date.now() + 60_000) });
    expect(second.unclassified.map((entry) => entry.blockedIssueId)).toEqual([ids.blockedByGeneric]);
    expect(await readGeneric()).toEqual(before);
  });

  it("converts reminders into monitors with audit, leaves human requests, and is idempotent", async () => {
    const { ids, agentId } = await seed();
    const now = new Date(Date.now());
    const svc = backlogBlockerMigrationService(db);

    const first = await svc.apply({ now });
    expect(first.plan).toHaveLength(2);

    const resumed = await db.select().from(issues).where(eq(issues.id, ids.blockedByReminder)).then((rows) => rows[0]!);
    expect(resumed.status).toBe("in_progress");
    expect(resumed.assigneeAgentId).toBe(agentId);
    expect(resumed.monitorNextCheckAt).not.toBeNull();
    expect(resumed.monitorNextCheckAt!.getTime()).toBeGreaterThan(now.getTime());

    const relationsAfter = await db.select().from(issueRelations);
    expect(relationsAfter.some((row) => row.issueId === ids.reminder && row.relatedIssueId !== ids.unowned)).toBe(false);
    expect(relationsAfter.some((row) => row.issueId === ids.jegor && row.relatedIssueId === ids.blockedByJegor)).toBe(true);
    expect(relationsAfter.some((row) => row.issueId === ids.realWork && row.relatedIssueId === ids.blockedByBoth)).toBe(true);
    expect(relationsAfter.some((row) => row.issueId === ids.realWork && row.relatedIssueId === ids.untouched)).toBe(true);

    const both = await db.select().from(issues).where(eq(issues.id, ids.blockedByBoth)).then((rows) => rows[0]!);
    expect(both.status).toBe("blocked");
    const reminder = await db.select().from(issues).where(eq(issues.id, ids.reminder)).then((rows) => rows[0]!);
    expect(reminder.status).toBe("backlog");
    // Unowned blocked task: the only blocker is kept, otherwise nothing would ever wake it.
    expect(first.skipped.map((item) => item.blockedIssueId)).toEqual([ids.unowned]);
    expect(relationsAfter.some((row) => row.issueId === ids.reminder && row.relatedIssueId === ids.unowned)).toBe(true);
    const unowned = await db.select().from(issues).where(eq(issues.id, ids.unowned)).then((rows) => rows[0]!);
    expect(unowned.status).toBe("blocked");

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, ids.blockedByReminder));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("AGE-8331");
    const audit = await db.select().from(activityLog).where(eq(activityLog.action, BACKLOG_BLOCKER_MIGRATION_ACTION));
    expect(audit).toHaveLength(2);
    expect(audit.find((row) => row.entityId === ids.blockedByReminder)?.details).toMatchObject({
      reason: expect.stringContaining("monitor"),
      removedBlockerIssueIds: [ids.reminder],
    });

    const afterFirst = await snapshot();
    const second = await svc.apply({ now: new Date(now.getTime() + 60_000) });
    expect(second.plan).toEqual([]);
    expect(second.humanRequests).toHaveLength(1);
    expect(second.skipped.map((item) => item.blockedIssueId)).toEqual([ids.unowned]);
    expect(await snapshot()).toEqual(afterFirst);
  });
});
