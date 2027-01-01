import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clipcityCities, clipcityCompanies, companies, createDb, issues, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { isClipcityIssue, isClipcityProject } from "../services/clipcity-project.js";

const support = await getEmbeddedPostgresTestSupport();
const companyId = "77777777-7777-4777-8777-777777777777";
const noCityId = "88888888-8888-4888-8888-888888888888";

(support.supported ? describe : describe.skip)("progetto ClipCity", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const ids = {} as Record<"linked" | "other" | "noCity" | "linkedIssue" | "otherIssue" | "noCityIssue" | "looseIssue", string>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-project-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([{ id: companyId, name: "City", issuePrefix: "CPR" }, { id: noCityId, name: "Plain", issuePrefix: "CPS" }]);
    const project = async (company: string, name: string) => (await db.insert(projects).values({ companyId: company, name }).returning())[0]!.id;
    const issue = async (company: string, projectId: string | null) =>
      (await db.insert(issues).values({ companyId: company, projectId, title: "t" }).returning())[0]!.id;
    ids.linked = await project(companyId, "Linked");
    ids.other = await project(companyId, "Other");
    ids.noCity = await project(noCityId, "No city");
    await db.insert(clipcityCities).values({ companyId, seed: "p", gridCols: 20, gridRows: 20 });
    await db.insert(clipcityCompanies).values([
      { companyId, kind: "product_tower", projectId: ids.linked },
      { companyId: noCityId, kind: "product_tower", projectId: ids.noCity },
    ]);
    ids.linkedIssue = await issue(companyId, ids.linked);
    ids.otherIssue = await issue(companyId, ids.other);
    ids.noCityIssue = await issue(noCityId, ids.noCity);
    ids.looseIssue = await issue(companyId, null);
  }, 120_000);
  afterAll(async () => { await database?.cleanup(); });

  it("vale solo per un progetto collegato alla città della sua azienda", async () => {
    expect(await isClipcityProject(db, companyId, ids.linked)).toBe(true);
    expect(await isClipcityProject(db, companyId, ids.other)).toBe(false);
    expect(await isClipcityProject(db, companyId, null)).toBe(false);
    expect(await isClipcityProject(db, noCityId, ids.noCity)).toBe(false);
    expect(await isClipcityIssue(db, companyId, ids.linkedIssue)).toBe(true);
    expect(await isClipcityIssue(db, companyId, ids.otherIssue)).toBe(false);
    expect(await isClipcityIssue(db, companyId, ids.looseIssue)).toBe(false);
    expect(await isClipcityIssue(db, noCityId, ids.noCityIssue)).toBe(false);
  });
});
