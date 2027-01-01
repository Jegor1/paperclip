import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, applyPendingMigrations, clipcityAccounts, clipcityLawyerCalls, clipcityLedger,
  clipcityParams, companies, createDb, type Db,
} from "@paperclipai/db";
import { settleClipcityLawSearch } from "./clipcity-law-payment.js";

const url = process.env.CLIPCITY_TEST_PGVECTOR_URL;

(url ? describe : describe.skip)("T073 lawyer payment in PostgreSQL", () => {
  let db: Db;
  const companyId = randomUUID();
  let requesterAgentId: string;
  let lawyerAgentId: string;
  let requesterAccountId: string;
  let lawyerAccountId: string;

  beforeAll(async () => {
    await applyPendingMigrations(url!);
    db = createDb(url!);
    await db.insert(companies).values({ id: companyId, name: "Law payment", issuePrefix: `LP${randomUUID().slice(0, 6).toUpperCase()}` });
    const [requester] = await db.insert(agents).values({ companyId, name: "Requester", role: "engineer" }).returning({ id: agents.id });
    const [lawyer] = await db.insert(agents).values({ companyId, name: "Lawyer", role: "lawyer" }).returning({ id: agents.id });
    requesterAgentId = requester!.id;
    lawyerAgentId = lawyer!.id;
    const [requesterAccount] = await db.insert(clipcityAccounts).values({ companyId, ownerAgentId: requesterAgentId, kind: "agent" }).returning({ id: clipcityAccounts.id });
    const [lawyerAccount] = await db.insert(clipcityAccounts).values({ companyId, ownerAgentId: lawyerAgentId, kind: "agent" }).returning({ id: clipcityAccounts.id });
    requesterAccountId = requesterAccount!.id;
    lawyerAccountId = lawyerAccount!.id;
    await db.insert(clipcityParams).values({ companyId, key: "law_search_cost_coins", valueJson: 6, updatedBy: "test" });
    await db.insert(clipcityLedger).values({ companyId, accountId: requesterAccountId, kind: "salary", amountCoins: 10, period: "2026-12", sourceRef: `salary:${requesterAgentId}`, description: "Test funds" });
  }, 120_000);

  afterAll(async () => { if (db) await db.$client.end({ timeout: 1 }); });

  it("transfers the fee once with a paid call record", async () => {
    await settleClipcityLawSearch(db)({ companyId, requesterAgentId, lawyerAgentId, query: "rent" });
    const calls = await db.select().from(clipcityLawyerCalls).where(eq(clipcityLawyerCalls.companyId, companyId));
    expect(calls).toMatchObject([{ requesterAgentId, question: "rent", costCoins: 6, paid: true, proceededAtOwnRisk: false }]);
    const entries = await db.select().from(clipcityLedger).where(eq(clipcityLedger.companyId, companyId));
    expect(entries.filter((entry) => entry.kind === "lawyer").map((entry) => [entry.accountId, entry.amountCoins]).sort()).toEqual([
      [lawyerAccountId, 6], [requesterAccountId, -6],
    ].sort());
  });

  it("refuses an unfunded request and records responsibility without a debit", async () => {
    await expect(settleClipcityLawSearch(db)({ companyId, requesterAgentId, lawyerAgentId, query: "appeal" })).rejects.toThrow(/proceed at your own responsibility/i);
    const calls = await db.select().from(clipcityLawyerCalls).where(and(eq(clipcityLawyerCalls.companyId, companyId), eq(clipcityLawyerCalls.question, "appeal")));
    expect(calls[0]).toMatchObject({ requesterAgentId, question: "appeal", costCoins: 6, paid: false, proceededAtOwnRisk: true });
    const entries = await db.select().from(clipcityLedger).where(eq(clipcityLedger.companyId, companyId));
    expect(entries.filter((entry) => entry.kind === "lawyer")).toHaveLength(2);
  });

  it("serializes concurrent calls against the same six-coin balance", async () => {
    const [requester] = await db.insert(agents).values({ companyId, name: "Concurrent requester", role: "engineer" }).returning({ id: agents.id });
    const [account] = await db.insert(clipcityAccounts).values({ companyId, ownerAgentId: requester!.id, kind: "agent" }).returning({ id: clipcityAccounts.id });
    await db.insert(clipcityLedger).values({ companyId, accountId: account!.id, kind: "salary", amountCoins: 6,
      period: "2026-12", sourceRef: `salary:${requester!.id}`, description: "Test funds" });
    const settle = settleClipcityLawSearch(db);
    const outcomes = await Promise.allSettled([
      settle({ companyId, requesterAgentId: requester!.id, lawyerAgentId, query: "rent" }),
      settle({ companyId, requesterAgentId: requester!.id, lawyerAgentId, query: "fine" }),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    const charges = await db.select().from(clipcityLedger).where(and(eq(clipcityLedger.accountId, account!.id), eq(clipcityLedger.kind, "lawyer")));
    expect(charges.map((entry) => entry.amountCoins)).toEqual([-6]);
    const calls = await db.select().from(clipcityLawyerCalls).where(eq(clipcityLawyerCalls.requesterAgentId, requester!.id));
    expect(calls.map((call) => [call.paid, call.proceededAtOwnRisk]).sort()).toEqual([[false, true], [true, false]].sort());
  });
});
