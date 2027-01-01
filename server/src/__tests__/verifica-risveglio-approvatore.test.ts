import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { approvalRecords } from "../services/approvals.js";
import { verificationApproverWork } from "../services/verification-approver-work.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const VERIFICA = "- versione.php risponde 0.4.8 per macOS e Windows\n- il test X passa e fallisce sul codice di prima";
const PROPOSTA = "- versione.php risponde 0.4.9 per macOS e Windows\n- il test X passa e fallisce sul codice di prima";
const MOTIVO = "La release è passata a 0.4.9 e la 0.4.8 non esce più";
const DESC = `Fai la cosa.\n\n## Verifica\n\n${VERIFICA}\n`;

type Wake = { agentId: string; options: Record<string, any> };

// AGE-6371: la richiesta di modifica della Verifica dà all'approvatore indicato un task suo e lo sveglia subito.
describeEmbeddedPostgres("Risveglio dell'approvatore delle richieste di verifica (AGE-6371)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const wakes: Wake[] = [];
  let failWake: Error | null = null;
  const wakeup = async (agentId: string, options: Record<string, any>) => {
    if (failWake) throw failWake;
    wakes.push({ agentId, options });
    return { id: randomUUID(), status: "queued" };
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-verifica-risveglio-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    wakes.length = 0;
    failWake = null;
    await db.delete(issueComments);
    await db.delete(activityLog);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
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
    const requesterId = randomUUID();
    const approverId = randomUUID();
    const requesterRun = randomUUID();
    const approverRun = randomUUID();
    const userId = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: `Risveglio ${companyId}`,
      issuePrefix: `RV${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(authUsers).values({
      id: userId, name: "Jegor", email: `${userId}@example.com`, emailVerified: true, createdAt: now, updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "operator",
    });
    await db.insert(agents).values([
      { id: requesterId, companyId, name: "Sviluppo Codex", role: "engineer", status: "active",
        adapterType: "codex_local", adapterConfig: { model: "gpt-5.5" }, runtimeConfig: {}, permissions: {} },
      { id: approverId, companyId, name: "Direzione", role: "ceo", status: "active",
        adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5" }, runtimeConfig: {}, permissions: {} },
    ]);
    await db.insert(heartbeatRuns).values([
      { id: requesterRun, companyId, agentId: requesterId, status: "running", invocationSource: "assignment",
        responsibleUserId: userId, contextSnapshot: {} },
      { id: approverRun, companyId, agentId: approverId, status: "running", invocationSource: "assignment",
        responsibleUserId: userId, contextSnapshot: {} },
    ]);
    const requester = appFor(agentActor(requesterId, companyId, requesterRun, userId));
    const created = await request(requester)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Rilascio", description: DESC, status: "todo", assigneeAgentId: requesterId });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: created.body.id } }).where(eq(heartbeatRuns.id, requesterRun));
    const approver = appFor(agentActor(approverId, companyId, approverRun, userId));
    return {
      companyId, requesterId, approverId, approverRun, requester, approver,
      issue: created.body as { id: string; identifier: string },
    };
  }

  async function reviewIssues(companyId: string, approvalId: string) {
    return db.select().from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "manual"), eq(issues.originId, approvalId)));
  }

  async function approvalRow(id: string) {
    return db.select().from(approvals).where(eq(approvals.id, id)).then((rows) => rows[0]!);
  }

  it("allows a new verification request with another vendor after the requester withdraws the first", async () => {
    const { companyId, requesterId, approverId, requester, issue } = await seed();
    const replacementId = randomUUID();
    await db.insert(agents).values({
      id: replacementId, companyId, name: "Direzione Hermes", role: "ceo", status: "active",
      adapterType: "hermes_local", adapterConfig: { model: "xiaomi/mimo-v2.6-pro" }, runtimeConfig: {}, permissions: {},
    });
    const first = await request(requester).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: PROPOSTA, motivo: MOTIVO, approvatoreAgentId: approverId });
    expect(first.status, JSON.stringify(first.body)).toBe(201);

    const withdrawn = await approvalRecords(db).withdraw(first.body.id, requesterId, MOTIVO);
    expect(withdrawn?.status).toBe("cancelled");
    const replacement = await request(requester).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: PROPOSTA, motivo: MOTIVO, approvatoreAgentId: replacementId });

    expect(replacement.status, JSON.stringify(replacement.body)).toBe(201);
    expect(replacement.body.approvatoreIndicato).toMatchObject({ agentId: replacementId, vendor: ["xiaomi"] });
    expect(await reviewIssues(companyId, replacement.body.id)).toMatchObject([
      { assigneeAgentId: replacementId, parentId: issue.id },
    ]);
  });

  it("richiesta da agente: l'approvatore indicato riceve un task suo e viene svegliato subito, con task e richiesta nel contesto", async () => {
    const { companyId, approverId, requester, issue } = await seed();
    const res = await request(requester).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: PROPOSTA, motivo: MOTIVO, approvatoreAgentId: approverId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const approvalId = res.body.id as string;

    const [lavoro, ...altri] = await reviewIssues(companyId, approvalId);
    expect(altri).toHaveLength(0);
    expect(lavoro).toMatchObject({ assigneeAgentId: approverId, parentId: issue.id, status: "todo", priority: "high" });
    expect(lavoro!.description).toContain(issue.identifier);
    expect(lavoro!.description).toContain(approvalId);
    expect(lavoro!.description).toContain("0.4.9");
    expect(lavoro!.description).toContain(MOTIVO);
    expect(lavoro!.description).toContain(`/api/issues/${issue.id}/verifica/richieste/${approvalId}/decisione`);
    expect(lavoro!.description).toContain("## Verifica");

    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.agentId).toBe(approverId);
    expect(wakes[0]!.options).toMatchObject({
      source: "assignment",
      reason: "verification_change_requested",
      payload: { issueId: lavoro!.id, verificaIssueId: issue.id, approvalId },
      contextSnapshot: {
        issueId: lavoro!.id,
        taskId: lavoro!.id,
        verificaIssueId: issue.id,
        verificaIssueIdentifier: issue.identifier,
        approvalId,
        attuale: VERIFICA,
        proposta: PROPOSTA,
        motivo: MOTIVO,
        wakeReason: "verification_change_requested",
      },
    });
    expect(res.body.risveglio).toMatchObject({ stato: "svegliato", lavoroIssueId: lavoro!.id, tentativi: 1 });
    expect((await approvalRow(approvalId)).payload).toMatchObject({ risveglio: { stato: "svegliato", lavoroIssueId: lavoro!.id } });
  });

  it("l'approvatore indicato decide via endpoint dedicato: payload con decisione, motivazione >= 30 e vendor; il suo task si chiude", async () => {
    const { companyId, approverId, approverRun, requester, approver, issue } = await seed();
    const res = await request(requester).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: PROPOSTA, motivo: MOTIVO, approvatoreAgentId: approverId });
    const approvalId = res.body.id as string;
    const [lavoro] = await reviewIssues(companyId, approvalId);
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: lavoro!.id } }).where(eq(heartbeatRuns.id, approverRun));

    await request(approver).post(`/api/issues/${issue.id}/verifica/richieste/${approvalId}/decisione`)
      .send({ decisione: "respingi", motivazione: "troppo corta" })
      .expect(422);
    const motivazione = "La 0.4.9 non è ancora uscita: la verifica attuale resta quella giusta";
    const decisa = await request(approver).post(`/api/issues/${issue.id}/verifica/richieste/${approvalId}/decisione`)
      .send({ decisione: "respingi", motivazione });
    expect(decisa.status, JSON.stringify(decisa.body)).toBe(200);

    const atteso = {
      esito: "respinta",
      motivazione,
      approvatore: { agentId: approverId, nome: "Direzione", vendor: ["anthropic"], board: false },
    };
    expect(decisa.body.decisione).toMatchObject(atteso);
    const row = await approvalRow(approvalId);
    expect(row.status).toBe("rejected");
    expect(row.payload).toMatchObject({ decisione: atteso, richiedente: { vendor: ["openai"] } });
    expect((row.payload as any).decisione.motivazione.length).toBeGreaterThanOrEqual(30);

    const [chiuso] = await reviewIssues(companyId, approvalId);
    expect(chiuso!.status).toBe("done");
    const commenti = await db.select().from(issueComments).where(eq(issueComments.issueId, lavoro!.id));
    expect(commenti.map((c) => c.body).join("\n")).toMatch(/PROVA 1: .*respinta.*decisione/);
  });

  it("risveglio fallito: registrato nella richiesta e nel registro, poi ritentato senza duplicare richiesta né task", async () => {
    const { companyId, approverId, requester, issue } = await seed();
    failWake = new Error("adapter non raggiungibile");
    const res = await request(requester).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: PROPOSTA, motivo: MOTIVO, approvatoreAgentId: approverId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const approvalId = res.body.id as string;
    expect(res.body.risveglio).toMatchObject({ stato: "fallito", tentativi: 1, ultimoErrore: "adapter non raggiungibile" });
    expect((await approvalRow(approvalId)).payload).toMatchObject({ risveglio: { stato: "fallito", tentativi: 1 } });
    const falliti = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, issue.id), eq(activityLog.action, "issue.verification_change_wake_failed")));
    expect(falliti).toHaveLength(1);
    expect(falliti[0]!.details).toMatchObject({ approvalId, approvatoreAgentId: approverId, errore: "adapter non raggiungibile" });
    expect(await reviewIssues(companyId, approvalId)).toHaveLength(1);

    // retry a mano (richiedente): stesso task, stessa richiesta
    failWake = null;
    const retry = await request(requester).post(`/api/issues/${issue.id}/verifica/richieste/${approvalId}/risveglio`).send({});
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body.risveglio).toMatchObject({ stato: "svegliato", tentativi: 2 });
    expect(wakes).toHaveLength(1);
    expect(await reviewIssues(companyId, approvalId)).toHaveLength(1);
    const richieste = await db.select().from(issueApprovals).where(eq(issueApprovals.issueId, issue.id));
    expect(richieste).toHaveLength(1);
  });

  it("il giro del server ritenta le richieste pendenti non svegliate (anche arretrate senza task) e lascia stare le altre", async () => {
    const { companyId, requesterId, approverId, issue } = await seed();
    // arretrata: come le 32 del 27/11, creata dal codice di prima, senza traccia di risveglio né task
    const [arretrata] = await db.insert(approvals).values({
      companyId, type: "verification_change", requestedByAgentId: requesterId, status: "pending",
      payload: {
        issueId: issue.id, issueIdentifier: issue.identifier, attuale: VERIFICA, attualeHash: "x", proposta: PROPOSTA,
        propostaHash: "y", motivo: MOTIVO,
        richiedente: { agentId: requesterId, userId: null, nome: "Sviluppo Codex", vendor: ["openai"] },
        approvatoreIndicato: { agentId: approverId, nome: "Direzione", vendor: ["anthropic"] },
      },
    }).returning();
    await db.insert(issueApprovals).values({ companyId, issueId: issue.id, approvalId: arretrata!.id, linkedByAgentId: requesterId });
    const approvalId = arretrata!.id;
    // una richiesta già decisa non si tocca
    await db.insert(approvals).values({
      companyId, type: "verification_change", requestedByAgentId: requesterId, status: "rejected",
      payload: { ...(arretrata!.payload as object) },
    });

    const work = verificationApproverWork(db, { issues: issueService(db), wakeup: wakeup as never });
    const giro = await work.retryPending({ now: new Date(), limit: 10 });
    expect(giro).toMatchObject({ svegliate: 1, fallite: 0 });
    expect(await reviewIssues(companyId, approvalId)).toHaveLength(1);
    expect((await approvalRow(approvalId)).payload).toMatchObject({ risveglio: { stato: "svegliato", tentativi: 1 } });

    const secondo = await work.retryPending({ now: new Date(), limit: 10 });
    expect(secondo).toMatchObject({ svegliate: 0, fallite: 0 });
    expect(wakes).toHaveLength(1);
  });

  it("retry dopo un risveglio riuscito: nessun altro wake, lo stato resta «svegliato»", async () => {
    const { companyId, approverId, requester, issue } = await seed();
    const res = await request(requester).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: PROPOSTA, motivo: MOTIVO, approvatoreAgentId: approverId });
    const approvalId = res.body.id as string;
    expect(wakes).toHaveLength(1);

    for (let i = 0; i < 2; i += 1) {
      const retry = await request(requester).post(`/api/issues/${issue.id}/verifica/richieste/${approvalId}/risveglio`).send({});
      expect(retry.status, JSON.stringify(retry.body)).toBe(200);
      expect(retry.body.risveglio).toMatchObject({ stato: "svegliato", tentativi: 1 });
    }
    expect(wakes).toHaveLength(1);
    expect(await reviewIssues(companyId, approvalId)).toHaveLength(1);
    expect((await approvalRow(approvalId)).payload).toMatchObject({ risveglio: { stato: "svegliato", tentativi: 1 } });
  });

  it("due ensure concorrenti: una sola richiesta, un solo task, un solo wake, stato finale «svegliato»", async () => {
    const { companyId, requesterId, approverId, issue } = await seed();
    const [pendente] = await db.insert(approvals).values({
      companyId, type: "verification_change", requestedByAgentId: requesterId, status: "pending",
      payload: {
        issueId: issue.id, issueIdentifier: issue.identifier, attuale: VERIFICA, attualeHash: "x", proposta: PROPOSTA,
        propostaHash: "y", motivo: MOTIVO,
        richiedente: { agentId: requesterId, userId: null, nome: "Sviluppo Codex", vendor: ["openai"] },
        approvatoreIndicato: { agentId: approverId, nome: "Direzione", vendor: ["anthropic"] },
      },
    }).returning();
    await db.insert(issueApprovals).values({ companyId, issueId: issue.id, approvalId: pendente!.id, linkedByAgentId: requesterId });
    const approvalId = pendente!.id;
    // wake lento: il secondo ensure parte mentre il primo è ancora in corso
    const slowWakeup = async (agentId: string, options: Record<string, any>) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return wakeup(agentId, options);
    };
    const work = verificationApproverWork(db, { issues: issueService(db), wakeup: slowWakeup as never });

    const esiti = await Promise.all([work.ensure(approvalId), work.ensure(approvalId), work.retryPending({ now: new Date(), limit: 10 })]);
    expect(esiti[0]?.stato === "svegliato" || esiti[1]?.stato === "svegliato").toBe(true);
    expect(wakes).toHaveLength(1);
    expect(await reviewIssues(companyId, approvalId)).toHaveLength(1);
    expect(await db.select().from(issueApprovals).where(eq(issueApprovals.issueId, issue.id))).toHaveLength(1);
    expect((await approvalRow(approvalId)).payload).toMatchObject({ risveglio: { stato: "svegliato", tentativi: 1 } });
  });
});
