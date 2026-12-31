import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb } from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const DESC = "Fai la cosa.\n\n## Verifica\n\n- versione.php risponde 0.4.8 per macOS e Windows\n- il test X passa e fallisce sul codice di prima\n";
const AGENCY_COMPANY_ID = "c924008f-c695-4f65-bd1a-9b77069cac37";
const MIGRATION_SQL = readFileSync(
  new URL("../../../packages/db/src/migrations/0599_company_require_issue_verification.sql", import.meta.url),
  "utf8",
);

// AGE-5163/AGE-5951: la regola «ogni task nasce con la sua Verifica» è un'impostazione della company
// (`require_issue_verification`), spenta per default così Paperclip si comporta come la versione ufficiale.
describeEmbeddedPostgres("regola Verifica come impostazione della company", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-verifica-impostazione-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(requireIssueVerification?: boolean) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Verifica ${companyId}`,
      issuePrefix: `VI${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      ...(requireIssueVerification === undefined ? {} : { requireIssueVerification }),
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Costruttore", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    return { companyId, agentId, svc: issueService(db) };
  }

  it("nasce spenta: una company nuova non ha la regola", async () => {
    const { companyId } = await seed();
    const [row] = await db.select({ on: companies.requireIssueVerification }).from(companies).where(eq(companies.id, companyId));
    expect(row?.on).toBe(false);
  });

  it("spenta: un agente crea, lavora e chiude un task senza Verifica, come nella versione ufficiale", async () => {
    const { companyId, agentId, svc } = await seed();
    const issue = await svc.create(companyId, {
      title: "Senza verifica", description: "solo testo", status: "todo", createdByAgentId: agentId, assigneeAgentId: agentId,
    });
    await expect(svc.update(issue.id, { status: "in_progress" })).resolves.toMatchObject({ status: "in_progress" });
    await expect(svc.update(issue.id, { status: "done" })).resolves.toMatchObject({ status: "done" });
  });

  it("accesa: rifiuta il task di un agente senza Verifica e accetta quello che la porta", async () => {
    const { companyId, agentId, svc } = await seed(true);
    await expect(svc.create(companyId, { title: "Senza verifica", description: "solo testo", status: "todo", createdByAgentId: agentId }))
      .rejects.toMatchObject({ status: 422, details: { code: "verifica_mancante" } });
    await expect(svc.create(companyId, { title: "Con verifica", description: DESC, status: "todo", createdByAgentId: agentId }))
      .resolves.toMatchObject({ title: "Con verifica" });
  });

  it("accesa: senza Verifica il task non si porta a mano in lavorazione né si chiude", async () => {
    const { companyId, agentId, svc } = await seed(true);
    const issue = await svc.create(companyId, {
      title: "Richiesta senza verifica", description: "Fai la cosa", status: "todo", originKind: "manual", assigneeAgentId: agentId,
    });
    await expect(svc.update(issue.id, { status: "in_progress" }))
      .rejects.toMatchObject({ status: 422, details: { code: "verifica_da_completare" } });
    await expect(svc.update(issue.id, { status: "done" }))
      .rejects.toMatchObject({ status: 422, details: { code: "verifica_mancante_per_done" } });
  });

  it("accesa: la Verifica scritta è immutabile", async () => {
    const { companyId, agentId, svc } = await seed(true);
    const issue = await svc.create(companyId, { title: "Con verifica", description: DESC, status: "todo", createdByAgentId: agentId });
    await expect(svc.update(issue.id, { description: DESC.replace("0.4.8", "0.4.9") }))
      .rejects.toMatchObject({ status: 403, details: { code: "verifica_immutabile" } });
  });

  it("la migrazione 0599 accende la regola per la company dell'agenzia", async () => {
    const statements = MIGRATION_SQL.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
    const update = statements.find((statement) => /^\s*(--[^\n]*\n\s*)*UPDATE\b/i.test(statement));
    expect(update).toBeDefined();
    const existing = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, AGENCY_COMPANY_ID));
    if (existing.length === 0) {
      await db.insert(companies).values({ id: AGENCY_COMPANY_ID, name: "Agenzia", issuePrefix: "AGX" });
    }
    const other = await seed();
    await db.execute(sql.raw(update!));
    const rows = await db.select({ id: companies.id, on: companies.requireIssueVerification }).from(companies);
    expect(rows.find((row) => row.id === AGENCY_COMPANY_ID)?.on).toBe(true);
    expect(rows.find((row) => row.id === other.companyId)?.on).toBe(false);
  });
});
