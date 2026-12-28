import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issueRelations,
  issueThreadInteractions,
  issues,
  sharedHumanRequestSubscribers,
  sharedHumanRequests,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  classifyHistoricalHumanRequest,
  historicalRequestScope,
  humanRequestMigrationService,
} from "../services/human-request-migration.js";

// AGE-8350 (AGE-8326 point 5): one-off migration of historical human requests.
// Preview classifies and never writes; apply is idempotent; lawful requests
// become shared interactions keyed by exact perimeter; the rest goes to the
// competent agent; afterwards no chain ends on a user.

describe("classifyHistoricalHumanRequest", () => {
  const item = (description: string, title = "Da approvare · Progetto · cosa") => ({ title, description });

  it("converts a single R1–R9 matter with lawful content", () => {
    expect(classifyHistoricalHumanRequest(item("Materia riservata: R2\n\nPosso cancellare il bucket vecchio?")))
      .toMatchObject({ decision: "convert", matter: "R2" });
  });

  it("reroutes forbidden asks to IT, Sicurezza or CTO", () => {
    expect(classifyHistoricalHumanRequest(item("Serve la API key di Stripe"))).toMatchObject({ decision: "reroute", category: "secret", destination: "Sicurezza" });
    expect(classifyHistoricalHumanRequest(item("Esegui il comando sul terminale: `sudo systemctl restart x`"))).toMatchObject({ decision: "reroute", category: "command", destination: "IT" });
    expect(classifyHistoricalHumanRequest(item("Puoi testare l'app?"))).toMatchObject({ decision: "reroute", category: "test", destination: "CTO" });
  });

  it("reroutes a request without a reserved matter to the chain", () => {
    expect(classifyHistoricalHumanRequest(item("Quale libreria preferisci?"))).toMatchObject({ decision: "reroute", category: "not_reserved", destination: "chain" });
  });

  it("marks conflicting or unknown cases as uncertain for the CTO", () => {
    for (const description of [
      "Materia riservata: R2\n\nMateria riservata: R4\n\nDue cose",
      "Materia riservata: R10\n\nProposta",
      "Impegno di Jegor\n\nChiamare il commercialista",
      "Materia riservata: R2\n\nEsegui il comando sul terminale per cancellare",
    ]) {
      expect(classifyHistoricalHumanRequest(item(description))).toMatchObject({ decision: "uncertain", destination: "CTO" });
    }
  });

  it("keys the exact perimeter: explicit list or exact text, never similarity", () => {
    const a = historicalRequestScope({ title: "Da approvare · X · cancellare (AGE-1)", description: "Materia riservata: R2\n\nPerimetro:\n- r2://b/a\n- r2://b/b\n" });
    const b = historicalRequestScope({ title: "Da approvare · X · cancellare (AGE-2)", description: "Materia riservata: R2\n\nPerimetro:\n- r2://b/b\n- r2://b/a\n" });
    const c = historicalRequestScope({ title: "Da approvare · X · cancellare (AGE-3)", description: "Materia riservata: R2\n\nPerimetro:\n- r2://b/a\n- r2://b/c\n" });
    expect(a.resources).toEqual(["r2://b/a", "r2://b/b"]);
    expect(b.resources).toEqual(a.resources);
    expect(c.resources).not.toEqual(a.resources);
    const t1 = historicalRequestScope({ title: "Q", description: "Posso  pubblicare?" });
    const t2 = historicalRequestScope({ title: "Q", description: "Posso pubblicare?" });
    const t3 = historicalRequestScope({ title: "Q", description: "Posso pubblicare oggi?" });
    expect(t1.resources).toEqual(t2.resources);
    expect(t3.resources).not.toEqual(t1.resources);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("human request migration (AGE-8350)", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID();
  const coder = randomUUID();
  const coder2 = randomUUID();
  const lead = randomUUID();
  const it_ = randomUUID();
  const sec = randomUUID();
  const cto = randomUUID();
  const jegor = "jegor-user";
  let counter = 0;
  const ids: Record<string, string> = {};

  async function issue(values: Partial<typeof issues.$inferInsert> & { title: string }) {
    counter += 1;
    const [row] = await db.insert(issues).values({
      companyId, status: "todo", priority: "medium", identifier: `MIG-${counter}`, ...values,
    }).returning();
    return row!;
  }

  async function block(blockerId: string, blockedId: string) {
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: blockedId, type: "blocks" });
  }

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-human-request-migration-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Mig", issuePrefix: "MIG", defaultResponsibleUserId: jegor });
    await db.insert(agents).values([
      { id: lead, companyId, name: "Lead Prodotti", role: "pm", adapterType: "codex_local" },
      { id: coder, companyId, name: "Coder", role: "engineer", adapterType: "codex_local", reportsTo: lead },
      { id: coder2, companyId, name: "Coder 2", role: "engineer", adapterType: "codex_local", reportsTo: lead },
      { id: it_, companyId, name: "IT", role: "devops", adapterType: "codex_local" },
      { id: sec, companyId, name: "Sicurezza", role: "general", adapterType: "codex_local" },
      { id: cto, companyId, name: "CTO", role: "cto", adapterType: "codex_local" },
    ]);
    await db.insert(authUsers).values({ id: jegor, name: "Jegor", email: `${randomUUID()}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: jegor, status: "active", membershipRole: "owner" });

    // Lawful R2 request blocking two agent tasks, plus an exact duplicate on another agent task.
    const w1 = await issue({ title: "Pulizia R2", status: "blocked", assigneeAgentId: coder });
    const w2 = await issue({ title: "Report spazio", status: "blocked", assigneeAgentId: coder2 });
    const w3 = await issue({ title: "Pulizia R2 bis", status: "blocked", assigneeAgentId: coder2 });
    const r2Body = "Materia riservata: R2\n\nPosso cancellare questi oggetti?\n\nPerimetro:\n- r2://backup/a.tar\n- r2://backup/b.tar\n";
    const h1 = await issue({ title: "Da approvare · Infra · cancellare backup (AGE-1)", description: r2Body, assigneeUserId: jegor, parentId: w1.id });
    const h1dup = await issue({ title: "Da approvare · Infra · cancellare backup (AGE-9)", description: r2Body, assigneeUserId: jegor, parentId: w3.id });
    await block(h1.id, w1.id); await block(h1.id, w2.id); await block(h1dup.id, w3.id);
    // Overlapping but different perimeter: a separate request.
    const w4 = await issue({ title: "Pulizia R2 ter", status: "blocked", assigneeAgentId: coder });
    const h4 = await issue({ title: "Da approvare · Infra · cancellare backup (AGE-4)", description: "Materia riservata: R2\n\nPerimetro:\n- r2://backup/a.tar\n- r2://backup/c.tar\n", assigneeUserId: jegor });
    await block(h4.id, w4.id);
    // Forbidden: secret → Sicurezza; test → CTO; no matter → lead of the waiting agent.
    const w5 = await issue({ title: "Integrazione", status: "blocked", assigneeAgentId: coder });
    const h5 = await issue({ title: "Token", description: "Mi serve il token API di Stripe", assigneeUserId: jegor });
    await block(h5.id, w5.id);
    const w6 = await issue({ title: "Build", status: "blocked", assigneeAgentId: coder2 });
    const h6 = await issue({ title: "Collaudo", description: "Puoi collaudare la build?", assigneeUserId: jegor });
    await block(h6.id, w6.id);
    const w7 = await issue({ title: "Scelta", status: "blocked", assigneeAgentId: coder });
    const h7 = await issue({ title: "Libreria", description: "Quale libreria preferisci?", assigneeUserId: jegor });
    await block(h7.id, w7.id);
    // Uncertain: R10 → CTO. Chain of two: agent ← agent ← human.
    const w8 = await issue({ title: "Mid", status: "blocked", assigneeAgentId: coder });
    const w9 = await issue({ title: "Top", status: "blocked", assigneeAgentId: coder2 });
    const h8 = await issue({ title: "Proposta", description: "Materia riservata: R10\n\nNuova regola", assigneeUserId: jegor });
    await block(h8.id, w8.id); await block(w8.id, w9.id);
    // Jegor's own task blocking nobody: untouched.
    const h10 = await issue({ title: "Nota personale", description: "Leggere report", assigneeUserId: jegor });
    Object.assign(ids, { w1: w1.id, w2: w2.id, w3: w3.id, w4: w4.id, w5: w5.id, w9: w9.id, h1: h1.id, h1dup: h1dup.id, h4: h4.id, h5: h5.id, h6: h6.id, h7: h7.id, h8: h8.id, h10: h10.id });
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });

  const routes = () => ({ IT: it_, Sicurezza: sec, CTO: cto });

  async function snapshot() {
    const rows = await db.select().from(issues).where(eq(issues.companyId, companyId));
    return {
      issues: rows.map((r) => [r.identifier, r.status, r.assigneeUserId, r.assigneeAgentId]).sort(),
      requests: (await db.select().from(sharedHumanRequests).where(eq(sharedHumanRequests.companyId, companyId))).length,
      subscribers: (await db.select().from(sharedHumanRequestSubscribers).where(eq(sharedHumanRequestSubscribers.companyId, companyId))).length,
      interactions: (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.companyId, companyId))).length,
      audit: (await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "issue.human_request_migrated")))).length,
      comments: (await db.select().from(issueComments).where(eq(issueComments.companyId, companyId))).length,
      relations: (await db.select().from(issueRelations).where(eq(issueRelations.companyId, companyId))).length,
    };
  }

  it("preview classifies every item and writes nothing", async () => {
    const before = await snapshot();
    const plan = await humanRequestMigrationService(db).plan(companyId, { routes: routes() });
    const byId = Object.fromEntries(plan.items.map((i) => [i.issueId, i]));
    expect(byId[ids.h1]).toMatchObject({ decision: "convert", matter: "R2", waitingIssueIds: expect.arrayContaining([ids.w1, ids.w2]) });
    expect(byId[ids.h1dup]).toMatchObject({ decision: "convert", duplicateOfIssueId: ids.h1 });
    expect(byId[ids.h4]).toMatchObject({ decision: "convert" });
    expect(byId[ids.h4].scopeDigest).not.toBe(byId[ids.h1].scopeDigest);
    expect(byId[ids.h5]).toMatchObject({ decision: "reroute", category: "secret", targetAgentId: sec });
    expect(byId[ids.h6]).toMatchObject({ decision: "reroute", category: "test", targetAgentId: cto });
    expect(byId[ids.h7]).toMatchObject({ decision: "reroute", category: "not_reserved", targetAgentId: lead });
    expect(byId[ids.h8]).toMatchObject({ decision: "uncertain", targetAgentId: cto });
    expect(byId[ids.h10]).toMatchObject({ decision: "untouched" });
    expect(plan.counts).toMatchObject({ convert: 3, reroute: 3, uncertain: 1, untouched: 1 });
    expect(await snapshot()).toEqual(before);

    const census = await humanRequestMigrationService(db).census(companyId);
    expect(census.chainsEndingOnUser).toBeGreaterThan(0);
    expect(census.byClass.lawful).toBeGreaterThan(0);
    expect(census.byClass.forbidden).toBeGreaterThan(0);
    expect(census.byClass.uncertain).toBeGreaterThan(0);
  });

  it("apply converts, reroutes and retires duplicates; a second apply changes nothing", async () => {
    const svc = humanRequestMigrationService(db);
    const first = await svc.apply(companyId, { runId: "mig-run-1", routes: routes() });
    expect(first.applied).toBe(7);
    const afterFirst = await snapshot();

    const requests = await db.select().from(sharedHumanRequests).where(eq(sharedHumanRequests.companyId, companyId));
    expect(requests).toHaveLength(2); // h1 + h1dup share one card, h4 is a different perimeter
    const subs = await db.select().from(sharedHumanRequestSubscribers).where(eq(sharedHumanRequestSubscribers.companyId, companyId));
    expect(subs.map((s) => s.issueId).sort()).toEqual([ids.w1, ids.w2, ids.w3, ids.w4].sort());

    const [h1, h1dup, h5, h7, h8, h10] = await Promise.all([ids.h1, ids.h1dup, ids.h5, ids.h7, ids.h8, ids.h10].map(async (id) =>
      (await db.select().from(issues).where(eq(issues.id, id)))[0]!));
    expect(h1).toMatchObject({ status: "cancelled", assigneeUserId: jegor });
    expect(h1dup.status).toBe("cancelled");
    expect(h5).toMatchObject({ status: "todo", assigneeUserId: null, assigneeAgentId: sec });
    expect(h7).toMatchObject({ assigneeAgentId: lead, assigneeUserId: null });
    expect(h8).toMatchObject({ assigneeAgentId: cto, assigneeUserId: null });
    expect(h10).toMatchObject({ status: "todo", assigneeUserId: jegor });

    const dupComment = await db.select().from(issueComments).where(eq(issueComments.issueId, ids.h1dup));
    expect(dupComment.at(-1)?.body).toContain("Doppione di MIG-");
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "issue.human_request_migrated")));
    expect(audit).toHaveLength(7);
    expect(audit.every((a) => (a.details as Record<string, unknown>).runId === "mig-run-1")).toBe(true);

    const second = await svc.apply(companyId, { runId: "mig-run-2", routes: routes() });
    expect(second.applied).toBe(0);
    expect(await snapshot()).toEqual(afterFirst);
  });

  it("census after the migration finds no chain ending on a user", async () => {
    const census = await humanRequestMigrationService(db).census(companyId);
    expect(census.chainsEndingOnUser).toBe(0);
    expect(census.byClass).toEqual({ lawful: 0, forbidden: 0, uncertain: 0 });
    expect(census.chainsChecked).toBeGreaterThan(0);
  });
});
