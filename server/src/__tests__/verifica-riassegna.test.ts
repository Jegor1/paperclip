import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, approvals, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const VERIFICA = "- versione.php risponde 0.4.8 per macOS e Windows\n- il test X passa e fallisce sul codice di prima";
const PROPOSTA = "- versione.php risponde 0.4.9 per macOS e Windows\n- il test X passa e fallisce sul codice di prima";
const MOTIVO = "La release è passata a 0.4.9 e la 0.4.8 non esce più";
const MOTIVO_RIASSEGNA = "La Direzione Claude è sullo stesso vendor del richiedente: serve un approvatore OpenAI";
const DESC = `Fai la cosa.\n\n## Verifica\n\n${VERIFICA}\n`;

// AGE-12128: Direzione e CTO riassegnano una richiesta Verifica pendente a un approvatore di vendor diverso dal richiedente.
describeEmbeddedPostgres("Riassegnazione di una richiesta Verifica (AGE-12128)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const wakes: Array<{ agentId: string; options: Record<string, any> }> = [];
  const wakeup = async (agentId: string, options: Record<string, any>) => {
    wakes.push({ agentId, options });
    return { id: randomUUID(), status: "queued" };
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-verifica-riassegna-");
    db = createDb(tempDb.connectionString);
  }, 30_000);
  afterEach(async () => {
    wakes.length = 0;
    await db.delete(issueComments);
    await db.delete(activityLog);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", issueRoutes(db, {} as never, { verificationApproverWakeup: wakeup as never }));
    app.use(errorHandler);
    return app;
  }
  function agentActor(agentId: string, companyId: string, runId: string, userId: string): Express.Request["actor"] {
    return {
      type: "agent", source: "agent_jwt", agentId, companyId, runId, onBehalfOfUserId: userId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "operator", status: "active" }],
    };
  }

  async function seed() {
    const companyId = randomUUID();
    const ids = { req: randomUUID(), dir: randomUUID(), cto: randomUUID(), openai: randomUUID(), claude2: randomUUID(), eng: randomUUID() };
    const userId = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: `Riassegna ${companyId}`, issuePrefix: `RA${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}` });
    await db.insert(authUsers).values({ id: userId, name: "Jegor", email: `${userId}@example.com`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "operator" });
    const claude = { adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5" } };
    const codex = { adapterType: "codex_local", adapterConfig: { model: "gpt-5.5" } };
    const base = { companyId, status: "active", runtimeConfig: {}, permissions: {} };
    await db.insert(agents).values([
      { ...base, id: ids.req, name: "Sviluppo Claude", role: "engineer", ...claude },
      { ...base, id: ids.dir, name: "Direzione", role: "ceo", ...claude },
      { ...base, id: ids.cto, name: "CTO", role: "general", ...claude },
      { ...base, id: ids.openai, name: "Direzione Codex", role: "ceo", ...codex },
      { ...base, id: ids.claude2, name: "Altro Claude", role: "engineer", ...claude },
      { ...base, id: ids.eng, name: "Ingegnere", role: "engineer", ...codex },
    ]);
    const runs: Record<string, string> = {};
    for (const [k, id] of Object.entries(ids)) {
      runs[k] = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runs[k], companyId, agentId: id, status: "running", invocationSource: "assignment", responsibleUserId: userId, contextSnapshot: {} });
    }
    const as = (k: keyof typeof ids) => appFor(agentActor(ids[k], companyId, runs[k]!, userId));
    // il richiedente è Claude, quindi l'approvatore iniziale deve essere OpenAI
    const created = await request(as("req")).post(`/api/companies/${companyId}/issues`)
      .send({ title: "Rilascio", description: DESC, status: "todo", assigneeAgentId: ids.req });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: created.body.id } }).where(eq(heartbeatRuns.id, runs.req!));
    const richiesta = await request(as("req")).post(`/api/issues/${created.body.id}/verifica/richieste`)
      .send({ proposta: PROPOSTA, motivo: MOTIVO, approvatoreAgentId: ids.eng });
    expect(richiesta.status, JSON.stringify(richiesta.body)).toBe(201);
    wakes.length = 0;
    return { companyId, ids, as, userId, issue: created.body as { id: string }, approvalId: richiesta.body.id as string, hash: richiesta.body.propostaHash as string };
  }

  const url = (issueId: string, approvalId: string) => `/api/issues/${issueId}/verifica/richieste/${approvalId}/riassegna`;

  it("la Direzione riassegna a un approvatore di altro vendor: stessa proposta e hash, nuovo approvatore svegliato, audit con motivo", async () => {
    const { companyId, ids, as, issue, approvalId, hash } = await seed();
    const res = await request(as("dir")).post(url(issue.id, approvalId)).send({ approvatoreAgentId: ids.openai, motivo: MOTIVO_RIASSEGNA });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ propostaHash: hash, proposta: PROPOSTA, motivo: MOTIVO, approvatoreIndicato: { agentId: ids.openai, nome: "Direzione Codex" } });

    const row = await db.select().from(approvals).where(eq(approvals.id, approvalId)).then((r) => r[0]!);
    expect(row.status).toBe("pending");
    expect(row.payload).toMatchObject({ propostaHash: hash, approvatoreIndicato: { agentId: ids.openai } });

    const stato = await request(as("req")).get(`/api/issues/${issue.id}/verifica`);
    expect(JSON.stringify(stato.body)).toContain(ids.openai);

    const [lavoro] = await db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.originKind, "manual"), eq(issues.originId, approvalId)));
    expect(lavoro!.assigneeAgentId).toBe(ids.openai);
    expect(wakes.map((w) => w.agentId)).toEqual([ids.openai]);

    const audit = await db.select().from(activityLog).where(eq(activityLog.action, "issue.verification_change_reassigned"));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.details).toMatchObject({ riassegnataDa: "Direzione", motivo: MOTIVO_RIASSEGNA, a: { agentId: ids.openai }, da: { agentId: ids.eng } });
    const commenti = await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id));
    expect(commenti.some((c) => c.body.includes("riassegnata") && c.body.includes(MOTIVO_RIASSEGNA))).toBe(true);
  });

  it("stesso vendor del richiedente: rifiutato 422 e niente cambia", async () => {
    const { ids, as, issue, approvalId } = await seed();
    const res = await request(as("cto")).post(url(issue.id, approvalId)).send({ approvatoreAgentId: ids.claude2, motivo: MOTIVO_RIASSEGNA });
    expect(res.status).toBe(422);
    expect(res.body.details?.code ?? res.body.code ?? JSON.stringify(res.body)).toContain("stesso_vendor");
    const row = await db.select().from(approvals).where(eq(approvals.id, approvalId)).then((r) => r[0]!);
    expect(row.payload).toMatchObject({ approvatoreIndicato: { agentId: ids.eng } });
  });

  it("solo Direzione e CTO; motivo di almeno 30 caratteri", async () => {
    const { ids, as, issue, approvalId } = await seed();
    await request(as("req")).post(url(issue.id, approvalId)).send({ approvatoreAgentId: ids.openai, motivo: MOTIVO_RIASSEGNA }).expect(403);
    await request(as("dir")).post(url(issue.id, approvalId)).send({ approvatoreAgentId: ids.openai, motivo: "corto" }).expect(400);
    await request(as("cto")).post(url(issue.id, approvalId)).send({ approvatoreAgentId: ids.openai, motivo: MOTIVO_RIASSEGNA }).expect(200);
  });
});
