import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, applyPendingMigrations, clipcityCityRules, clipcityFines, clipcityLaws, clipcityPatrols,
  clipcityPrecedents, companies, createDb, issues, type Db,
} from "@paperclipai/db";
import { clipcityLawSearch, seedClipcityLegalCorpus } from "./clipcity-law-repository.js";
import { clipcityLawRequester } from "./clipcity-law-requester.js";

const url = process.env.CLIPCITY_TEST_PGVECTOR_URL;
const vector = () => [1, ...Array<number>(1535).fill(0)];

(url ? describe : describe.skip)("T073 pgvector corpus and updates", () => {
  let db: Db;
  let companyId: string;
  let otherCompanyId: string;
  let lawyerId: string;
  let engineerId: string;
  const embed = vi.fn(async (_text: string) => vector());

  beforeAll(async () => {
    await applyPendingMigrations(url!);
    db = createDb(url!);
    companyId = randomUUID();
    otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "T073 city", issuePrefix: "T73" },
      { id: otherCompanyId, name: "T073 other city", issuePrefix: "T74" },
    ]);
    const [lawyer] = await db.insert(agents).values({ companyId, name: "Lawyer", role: "lawyer" }).returning({ id: agents.id });
    const [engineer] = await db.insert(agents).values({ companyId, name: "Engineer", role: "developer" }).returning({ id: agents.id });
    lawyerId = lawyer!.id;
    engineerId = engineer!.id;
  }, 120_000);

  afterAll(async () => {
    if (db) await db.$client.end({ timeout: 1 });
  });

  it("seeds both English corpora once and searches laws separately from city rules", async () => {
    await seedClipcityLegalCorpus(db, companyId, embed);
    expect(await db.select().from(clipcityLaws).where(eq(clipcityLaws.companyId, companyId))).toHaveLength(5);
    expect(await db.select().from(clipcityCityRules).where(eq(clipcityCityRules.companyId, companyId))).toHaveLength(4);
    expect(embed).toHaveBeenCalledTimes(5);
    await seedClipcityLegalCorpus(db, companyId, embed);
    expect(embed).toHaveBeenCalledTimes(5);
    const result = await clipcityLawSearch(db, embed)({ companyId, agentId: lawyerId, query: "rent" });
    expect(result.laws.length).toBeGreaterThan(0);
    expect(result.cityRules.some((row) => row.code === "RULE-003")).toBe(true);
    expect(result.precedents).toEqual([]);
  });

  it("backfills a legacy law without an embedding once and makes its effective version searchable", async () => {
    const title = "LAW-002 — Council independence";
    const [legacy] = await db.insert(clipcityLaws).values({ companyId, title, version: 2, bodyEn: "Updated council independence and rent law", effectiveFrom: new Date("2026-12-24T00:00:00Z") })
      .returning({ id: clipcityLaws.id });
    const before = await clipcityLawSearch(db, embed)({ companyId, agentId: lawyerId, query: "council" });
    expect(before.laws.some((row) => row.title === title)).toBe(false);
    const embedsBefore = embed.mock.calls.length;
    await seedClipcityLegalCorpus(db, companyId, embed);
    expect(embed.mock.calls.length).toBe(embedsBefore + 1);
    const [backfilled] = await db.select({ embedding: clipcityLaws.embedding }).from(clipcityLaws).where(eq(clipcityLaws.id, legacy!.id));
    expect(backfilled?.embedding).toHaveLength(1536);
    await seedClipcityLegalCorpus(db, companyId, embed);
    expect(embed.mock.calls.length).toBe(embedsBefore + 1);
    const after = await clipcityLawSearch(db, embed)({ companyId, agentId: lawyerId, query: "council" });
    expect(after.laws.filter((row) => row.title === title).map((row) => row.version)).toEqual([2]);
  });

  it("retrieves only final precedents of this company", async () => {
    const [patrol] = await db.insert(clipcityPatrols).values({ companyId, officerAgentId: engineerId, targetKind: "agent", targetRef: engineerId, rulesChecked: [], startedAt: new Date(), outcome: "fine" }).returning({ id: clipcityPatrols.id });
    const [fine] = await db.insert(clipcityFines).values({ companyId, patrolId: patrol!.id, defendantAgentId: engineerId, defendantProvider: "openai", officerProvider: "anthropic", articleId: "LAW-003", evidenceJson: {}, severity: "light", amountCoins: 10, status: "confirmed", verdictAt: new Date() }).returning({ id: clipcityFines.id });
    const [precedent] = await db.insert(clipcityPrecedents).values({ companyId, fineId: fine!.id, summaryEn: "Final judgment on a rent fine", embedding: vector(), finalAt: new Date() }).returning({ id: clipcityPrecedents.id });
    await db.insert(clipcityPrecedents).values({ companyId, fineId: fine!.id, summaryEn: "Future judgment", embedding: vector(), finalAt: new Date("2099-01-01T00:00:00Z") });
    const [pending] = await db.insert(clipcityFines).values({ companyId, patrolId: patrol!.id, defendantAgentId: engineerId, defendantProvider: "openai", officerProvider: "anthropic", articleId: "LAW-003", evidenceJson: {}, severity: "light", amountCoins: 10 }).returning({ id: clipcityFines.id });
    await expect(db.insert(clipcityPrecedents).values({ companyId, fineId: pending!.id, summaryEn: "Premature precedent", embedding: vector(), finalAt: new Date() }))
      .rejects.toThrow(/final fine decision/);
    await expect(db.update(clipcityPrecedents).set({ summaryEn: "Rewritten judgment" }).where(eq(clipcityPrecedents.id, precedent!.id)))
      .rejects.toThrow(/immutable/);
    await expect(db.delete(clipcityPrecedents).where(eq(clipcityPrecedents.id, precedent!.id)))
      .rejects.toThrow(/immutable/);
    const result = await clipcityLawSearch(db, embed)({ companyId, agentId: lawyerId, query: "rent fine" });
    expect(result.precedents.map((row) => row.id)).toEqual([precedent!.id]);
    await db.update(clipcityFines).set({ status: "awaiting_judge", verdictAt: null }).where(eq(clipcityFines.id, fine!.id));
    const reopened = await clipcityLawSearch(db, embed)({ companyId, agentId: lawyerId, query: "rent fine" });
    expect(reopened.precedents).toEqual([]);
    await expect(clipcityLawSearch(db, embed)({ companyId: otherCompanyId, agentId: lawyerId, query: "rent fine" })).rejects.toThrow(/lawyer/i);
  });

  it("returns the newest effective versions after law and city-rule updates", async () => {
    const title = "LAW-001 — Supervisor orders";
    await db.insert(clipcityLaws).values({ companyId, title, version: 2, bodyEn: "Updated supervisor law for rent", embedding: vector(), effectiveFrom: new Date("2026-12-24T00:00:00Z") });
    await db.insert(clipcityLaws).values({ companyId, title, version: 3, bodyEn: "Future law", embedding: vector(), effectiveFrom: new Date("2099-01-01T00:00:00Z") });
    await db.insert(clipcityCityRules).values({ companyId, code: "RULE-003", version: 2, bodyEn: "Rent changes after a city council update", effectiveFrom: new Date("2026-12-24T00:00:00Z") });
    const result = await clipcityLawSearch(db, embed)({ companyId, agentId: lawyerId, query: "rent" });
    expect(result.laws.filter((row) => row.title === title).map((row) => row.version)).toEqual([2]);
    expect(result.cityRules.filter((row) => row.code === "RULE-003").map((row) => row.version)).toEqual([2]);
    expect(await db.select().from(clipcityLaws).where(and(eq(clipcityLaws.companyId, companyId), eq(clipcityLaws.title, title)))).toHaveLength(3);
  });

  it("rejects non-lawyer roles before embedding or retrieval", async () => {
    embed.mockClear();
    await expect(clipcityLawSearch(db, embed)({ companyId, agentId: engineerId, query: "fine" })).rejects.toThrow(/lawyer/i);
    expect(embed).not.toHaveBeenCalled();
  });

  it("uses the assigned parent task as payer for human-created and third-party-created lawyer tasks", async () => {
    const [parent] = await db.insert(issues).values({ companyId, title: "Request legal advice", assigneeAgentId: engineerId }).returning();
    const [coordinator] = await db.insert(agents).values({ companyId, name: "Coordinator", role: "manager" }).returning({ id: agents.id });
    const children = await db.insert(issues).values([
      { companyId, title: "Human-created lawyer task", parentId: parent!.id, assigneeAgentId: lawyerId, createdByUserId: "human" },
      { companyId, title: "Third-party-created lawyer task", parentId: parent!.id, assigneeAgentId: lawyerId, createdByAgentId: coordinator!.id },
    ]).returning();
    for (const child of children) {
      await expect(clipcityLawRequester(db, companyId, child, lawyerId)).resolves.toBe(engineerId);
    }
    const [unlinked] = await db.insert(issues).values({ companyId, title: "Unlinked lawyer task", assigneeAgentId: lawyerId, createdByAgentId: engineerId }).returning();
    await expect(clipcityLawRequester(db, companyId, unlinked!, lawyerId)).rejects.toThrow(/verified task assignment/);
  });
});
