import { and, eq } from "drizzle-orm";
import { clipcityCities, clipcityCompanies, issues, type Db } from "@paperclipai/db";

/**
 * Progetto ClipCity: un progetto collegato alla città della sua azienda (una torre o una fabbrica in
 * `clipcity_companies`). La guardia R1-R9 e gli strumenti della città valgono solo lì; in ogni dubbio, no.
 */
export async function isClipcityProject(db: Db, companyId: string, projectId: unknown): Promise<boolean> {
  if (typeof projectId !== "string" || !projectId) return false;
  const [row] = await db
    .select({ id: clipcityCompanies.id })
    .from(clipcityCompanies)
    .innerJoin(clipcityCities, eq(clipcityCities.companyId, clipcityCompanies.companyId))
    .where(and(eq(clipcityCompanies.companyId, companyId), eq(clipcityCompanies.projectId, projectId)))
    .limit(1);
  return Boolean(row);
}

/** Come sopra, partendo dal task del run. Un errore di lettura non accende nulla. */
export async function isClipcityIssue(db: Db, companyId: string, issueId: string): Promise<boolean> {
  try {
    const [row] = await db
      .select({ id: clipcityCompanies.id })
      .from(issues)
      .innerJoin(clipcityCompanies, and(eq(clipcityCompanies.projectId, issues.projectId), eq(clipcityCompanies.companyId, issues.companyId)))
      .innerJoin(clipcityCities, eq(clipcityCities.companyId, clipcityCompanies.companyId))
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
      .limit(1);
    return Boolean(row);
  } catch {
    return false;
  }
}
