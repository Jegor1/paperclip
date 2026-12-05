import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { companyRoutes } from "../routes/companies.js";
import { errorHandler } from "../middleware/index.js";
import {
  assertCancelledWaitCleanupOperator,
  CANCELLED_WAIT_KIND,
  CANCELLED_WAIT_STATUS,
  CANCELLED_WAIT_CLEANUP_ISSUE_ID,
  countCancelledWaits,
  deleteMeasuredCancelledWaits,
  exportCancelledWaits,
  measureCancelledWaits,
} from "../services/cancelled-deliberate-wait-cleanup.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("AGE-7038 cancelled wait maintenance", () => {
  const companyId = "c924008f-c695-4f65-bd1a-9b77069cac37";
  const agentId = randomUUID();
  const otherAgentId = randomUUID();
  const runId = randomUUID();
  const sourceIssueId = randomUUID();
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const appFor = (source: "agent_jwt" | "agent_key") => {
    const app = express();
    app.use((req, _res, next) => {
      (req as any).actor = { type: "agent", companyId, agentId, runId, source };
      next();
    });
    app.use("/api/companies", companyRoutes(db));
    app.use(errorHandler);
    return app;
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-age-7040-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Maintenance fixture", issuePrefix: "TST" });
    await db.insert(agents).values([agentId, otherAgentId].map((id, index) => ({
      id, companyId, name: `Agent ${index}`, role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    })));
    await db.insert(issues).values([
      { id: CANCELLED_WAIT_CLEANUP_ISSUE_ID, companyId, title: "Authorized cleanup", status: "in_progress", assigneeAgentId: agentId, issueNumber: 1, identifier: "TST-1" },
      { id: sourceIssueId, companyId, title: "Source", status: "in_progress", issueNumber: 2, identifier: "TST-2" },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, scopeKind: "issue", issueId: CANCELLED_WAIT_CLEANUP_ISSUE_ID, status: "running" });
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  it("keeps other kinds and statuses, requires an exact measurement, and audits the deletion", async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const action = (kind: string, status: string, createdAt: Date) => ({
      id: randomUUID(), companyId, sourceIssueId, kind, status, ownerType: "agent",
      cause: kind, fingerprint: randomUUID(), evidence: {}, nextAction: "Review", createdAt, updatedAt: createdAt,
    });
    const targetOld = action(CANCELLED_WAIT_KIND, CANCELLED_WAIT_STATUS, old);
    const targetNew = action(CANCELLED_WAIT_KIND, CANCELLED_WAIT_STATUS, now);
    const otherKind = action("missing_disposition", CANCELLED_WAIT_STATUS, now);
    const otherStatus = action(CANCELLED_WAIT_KIND, "resolved", now);
    await db.insert(issueRecoveryActions).values([targetOld, targetNew, otherKind, otherStatus]);

    await expect(assertCancelledWaitCleanupOperator(db, { companyId, agentId: otherAgentId, runId, actorSource: "agent_jwt" })).rejects.toMatchObject({ status: 403 });
    await expect(assertCancelledWaitCleanupOperator(db, { companyId, agentId, runId, actorSource: "agent_key" })).rejects.toMatchObject({ status: 403 });
    await assertCancelledWaitCleanupOperator(db, { companyId, agentId, runId, actorSource: "agent_jwt" });
    const measured = await measureCancelledWaits(db, { companyId, agentId, runId });
    expect(measured).toMatchObject({ total: 2, createdLast24Hours: 1 });
    const route = `/api/companies/${companyId}/maintenance/cancelled-deliberate-waits`;
    const exportedHttp = await request(appFor("agent_jwt"))
      .get(`${route}/export`)
      .query({ measuredAt: measured.measuredAt, expectedCount: String(measured.total) })
      .buffer(true)
      .parse((res, callback) => {
        res.setEncoding("utf8");
        let body = "";
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => callback(null, body));
      });
    expect(exportedHttp.status).toBe(200);
    expect(exportedHttp.headers["content-type"]).toMatch(/application\/x-ndjson/);
    expect((exportedHttp.body as string).trim().split("\n").map(line => JSON.parse(line).id).sort())
      .toEqual([targetOld.id, targetNew.id].sort());
    expect((await request(appFor("agent_key")).get(route)).status).toBe(403);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    await expect(assertCancelledWaitCleanupOperator(db, { companyId, agentId, runId, actorSource: "agent_jwt" })).rejects.toMatchObject({ status: 403 });
    expect((await request(appFor("agent_jwt")).get(route)).status).toBe(403);
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId));
    const exported = [];
    for await (const row of exportCancelledWaits(db, companyId, new Date(measured.measuredAt))) exported.push(row.id);
    expect(exported.sort()).toEqual([targetOld.id, targetNew.id].sort());

    await expect(deleteMeasuredCancelledWaits(db, {
      companyId, measuredAt: new Date(measured.measuredAt), expectedCount: 1, agentId, runId,
    })).rejects.toMatchObject({ status: 409 });
    expect((await countCancelledWaits(db, companyId)).total).toBe(2);

    const result = await deleteMeasuredCancelledWaits(db, {
      companyId, measuredAt: new Date(measured.measuredAt), expectedCount: 2, agentId, runId,
    });
    expect(result).toEqual({ deletedCount: 2, remainingCount: 0 });
    const survivors = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions);
    expect(survivors.map(row => row.id).sort()).toEqual([otherKind.id, otherStatus.id].sort());
    const [audit] = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "issue_recovery_actions.cancelled_deliberate_wait_cleanup"),
    ));
    expect(audit).toMatchObject({ agentId, runId, entityId: CANCELLED_WAIT_CLEANUP_ISSUE_ID,
      details: { measuredCount: 2, deletedCount: 2, remainingCount: 0 } });
  });
});
