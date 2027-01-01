import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clipcityCompanies, companies, costEvents, createDb, projects,
  startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { factoryBudgetSnapshot, factoryBudgetSnapshots } from "../services/clipcity-factory-budget.js";

describe("FR-044 soft dollar budget per factory", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  let factoryId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-factory-budget-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Budget city", issuePrefix: "BGT" },
      { id: otherCompanyId, name: "Other city", issuePrefix: "OBG" },
    ]);
    const [project, other] = await db.insert(projects).values([
      { companyId, name: "Factory project" },
      { companyId: otherCompanyId, name: "Other project" },
    ]).returning();
    const [factory] = await db.insert(clipcityCompanies).values({ companyId, kind: "product_tower",
      projectId: project!.id, softBudgetUsdCents: 1_000 }).returning();
    factoryId = factory!.id;
    await db.insert(costEvents).values([
      { companyId, projectId: project!.id, usageKind: "decision", provider: "test", model: "test", costCents: 1_250,
        occurredAt: new Date("2027-01-05T00:00:00Z") },
      { companyId, projectId: project!.id, usageKind: "decision", provider: "test", model: "test", costCents: 500,
        occurredAt: new Date("2027-02-05T00:00:00Z") },
      { companyId: otherCompanyId, projectId: other!.id, usageKind: "decision", provider: "test", model: "test", costCents: 9_000,
        occurredAt: new Date("2027-01-05T00:00:00Z") },
    ]);
  }, 90_000);

  afterAll(async () => { await database?.cleanup(); }, 30_000);

  it("FR-044 reports monthly dollars and crossing the soft cap without a spending gate", async () => {
    expect(await factoryBudgetSnapshot(db, companyId, factoryId, "2027-01")).toEqual({
      factoryId, month: "2027-01", budgetUsdCents: 1_000, spentUsdCents: 1_250,
      remainingUsdCents: -250, exceeded: true,
    });
    expect(await factoryBudgetSnapshot(db, companyId, factoryId, "2027-02")).toMatchObject({
      spentUsdCents: 500, exceeded: false,
    });
  });

  it("FR-044 refuses a factory from another company", async () => {
    await expect(factoryBudgetSnapshot(db, otherCompanyId, factoryId, "2027-01")).rejects.toThrow();
  });

  it("FR-044 lists the factory budgets for a company balance", async () => {
    expect(await factoryBudgetSnapshots(db, companyId, "2027-01")).toEqual([
      expect.objectContaining({ factoryId, spentUsdCents: 1_250, exceeded: true }),
    ]);
    expect(await factoryBudgetSnapshots(db, otherCompanyId, "2027-01")).toEqual([]);
  });
});
