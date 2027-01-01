import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, approvals, companies, createDb, type Db } from "@paperclipai/db";
import { approvalRecords } from "../services/approvals.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const reason = "Superata: il run context dello Sbloccatore è stato corretto.";

(support.supported ? describe : describe.skip)("approval withdraw persistence", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-approval-withdraw-");
    db = createDb(temp.connectionString);
  });
  afterAll(async () => { await temp?.cleanup(); });

  async function pendingBoardApproval(type = "request_board_approval") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Withdraw test", issuePrefix: `W${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Sbloccatore" });
    const [approval] = await db.insert(approvals).values({
      companyId,
      type,
      requestedByAgentId: agentId,
      status: "pending",
      payload: { title: "Run context non valido" },
    }).returning();
    return { approval: approval!, agentId };
  }

  const read = (id: string) => db.select().from(approvals).where(eq(approvals.id, id)).then((rows) => rows[0]!);
  const audits = (id: string) => db.select().from(activityLog)
    .where(and(eq(activityLog.entityId, id), eq(activityLog.action, "approval.withdrawn")));

  it("closes the approval and writes the audit for the requesting agent in one commit", async () => {
    const { approval, agentId } = await pendingBoardApproval();

    const withdrawn = await approvalRecords(db).withdraw(approval.id, agentId, reason);

    expect(withdrawn).toMatchObject({ status: "cancelled", decidedByUserId: null, decisionNote: reason });
    const [audit, ...rest] = await audits(approval.id);
    expect(rest).toHaveLength(0);
    expect(audit).toMatchObject({ actorType: "agent", actorId: agentId, agentId, entityType: "approval" });
    expect(audit!.details).toMatchObject({ type: "request_board_approval", reason });
  });

  it("withdraws a verification change and records its type without a board decision", async () => {
    const { approval, agentId } = await pendingBoardApproval("verification_change");

    const withdrawn = await approvalRecords(db).withdraw(approval.id, agentId, reason);

    expect(withdrawn).toMatchObject({ status: "cancelled", decidedByUserId: null, decisionNote: reason });
    const [audit, ...rest] = await audits(approval.id);
    expect(rest).toHaveLength(0);
    expect(audit!.details).toMatchObject({ type: "verification_change", reason });
  });

  it("rolls the withdraw back when the audit cannot be written, so a retry still audits it", async () => {
    const { approval, agentId } = await pendingBoardApproval();

    // A run id without a heartbeat_runs row violates the activity_log FK.
    await expect(approvalRecords(db).withdraw(approval.id, agentId, reason, randomUUID())).rejects.toThrow();
    expect((await read(approval.id)).status).toBe("pending");
    expect(await audits(approval.id)).toHaveLength(0);

    await approvalRecords(db).withdraw(approval.id, agentId, reason);
    expect((await read(approval.id)).status).toBe("cancelled");
    expect(await audits(approval.id)).toHaveLength(1);
  });

  it("does not let a concurrent revision request reopen a withdrawn approval", async () => {
    const { approval, agentId } = await pendingBoardApproval();
    // requestRevision reads the approval as pending; the withdraw commits
    // right before its update runs.
    const racing = Object.create(db) as Db;
    racing.transaction = (async (...args: Parameters<Db["transaction"]>) => {
      await approvalRecords(db).withdraw(approval.id, agentId, reason);
      return db.transaction(...args);
    }) as Db["transaction"];

    await expect(approvalRecords(racing).requestRevision(approval.id, "user-board", "Rivedi")).rejects.toThrow(
      "Only pending approvals can request revision",
    );
    expect(await read(approval.id)).toMatchObject({ status: "cancelled", decidedByUserId: null, decisionNote: reason });
  });
});
