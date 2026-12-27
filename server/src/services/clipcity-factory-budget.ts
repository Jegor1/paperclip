import { and, eq, gte, lt, sql } from "drizzle-orm";
import { clipcityCompanies, costEvents, projects, type Db } from "@paperclipai/db";
import { notFound } from "../errors.js";

/** A reporting-only dollar ceiling. No execution or hiring path calls this service. */
export async function factoryBudgetSnapshot(db: Db, companyId: string, factoryId: string, month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("Expected month YYYY-MM");
  const [factory] = await db.select({ id: clipcityCompanies.id, projectId: clipcityCompanies.projectId,
    budget: clipcityCompanies.softBudgetUsdCents }).from(clipcityCompanies)
    .where(and(eq(clipcityCompanies.companyId, companyId), eq(clipcityCompanies.id, factoryId))).limit(1);
  if (!factory) throw notFound("Factory is not in this company");
  if (factory.budget !== null && (!Number.isSafeInteger(factory.budget) || factory.budget < 0))
    throw new Error("Invalid factory dollar budget");
  let spentUsdCents: number | null = null;
  if (factory.projectId) {
    const [project] = await db.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.companyId, companyId), eq(projects.id, factory.projectId))).limit(1);
    if (project) {
      const start = new Date(`${month}-01T00:00:00Z`);
      const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
      const [sum] = await db.select({ cents: sql<string>`coalesce(sum(${costEvents.costCents}), 0)` })
        .from(costEvents).where(and(eq(costEvents.companyId, companyId), eq(costEvents.projectId, project.id),
          gte(costEvents.occurredAt, start), lt(costEvents.occurredAt, end)));
      spentUsdCents = Math.round(Number(sum?.cents ?? 0));
      if (!Number.isSafeInteger(spentUsdCents) || spentUsdCents < 0) throw new Error("Invalid factory dollar spend");
    }
  }
  const budgetUsdCents = factory.budget;
  return { factoryId, month, budgetUsdCents, spentUsdCents,
    remainingUsdCents: budgetUsdCents !== null && spentUsdCents !== null ? budgetUsdCents - spentUsdCents : null,
    exceeded: budgetUsdCents !== null && spentUsdCents !== null ? spentUsdCents > budgetUsdCents : null };
}

/** Company balance/factory dossier projection; unknown attribution stays null. */
export async function factoryBudgetSnapshots(db: Db, companyId: string, month: string) {
  const factories = await db.select({ id: clipcityCompanies.id, kind: clipcityCompanies.kind,
    projectId: clipcityCompanies.projectId, clientId: clipcityCompanies.clientId })
    .from(clipcityCompanies).where(eq(clipcityCompanies.companyId, companyId));
  return Promise.all(factories.map(async (factory) => ({
    ...await factoryBudgetSnapshot(db, companyId, factory.id, month),
    kind: factory.kind, projectId: factory.projectId, clientId: factory.clientId,
  })));
}
