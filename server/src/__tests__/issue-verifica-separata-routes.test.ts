import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { parseVerifica } from "../services/issue-verification.js";
import { assertVerificaBoundary, configureVerificaWriterFromEnv, setVerificaWriter, type VerificaWriter } from "../services/verifica-store.js";
import { createSqlVerificaWriter } from "../services/verifica-sql-writer.js";
import { createVerificaSocketServer } from "../services/verifica-socket.js";
import { createCreaTaskHandler, createSqlCreaTaskStore, startCreaTaskServer, createHttpVerificaWriter } from "../services/crea-task-service.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const VERIFICA = "- versione.php risponde 0.4.8 per macOS e Windows\n- il test X passa e fallisce sul codice di prima";
const DESC = `Fai la cosa.\n\n## Verifica\n\n${VERIFICA}\n`;

// AGE-5951: la Verifica sta in verifica.issue_verifiche, la scrive solo la connessione paperclip_crea_task.
describeEmbeddedPostgres("Verifica separata (AGE-5951)", () => {
  let db!: ReturnType<typeof createDb>;
  let writerDb!: ReturnType<typeof createDb>;
  let realWriter!: VerificaWriter;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-verifica-separata-");
    db = createDb(tempDb.connectionString);
    // Il ruolo esclusivo: login proprio, solo i permessi che la migrazione 0335 gli concede.
    await db.execute(sql.raw("create role paperclip_crea_task login password 'prova'"));
    await db.execute(sql.raw("grant usage on schema verifica to paperclip_crea_task"));
    await db.execute(sql.raw("grant select, insert, update on verifica.issue_verifiche to paperclip_crea_task"));
    await db.execute(sql.raw("grant select on public.issues, public.approvals, public.issue_approvals to paperclip_crea_task"));
    const url = new URL(tempDb.connectionString);
    url.username = "paperclip_crea_task";
    url.password = "prova";
    writerDb = createDb(url.toString());
    realWriter = createSqlVerificaWriter(writerDb);
    setVerificaWriter(realWriter);
  }, 30_000);

  afterEach(async () => {
    setVerificaWriter(realWriter);
    await db.delete(issueComments);
    await db.delete(activityLog);
  });

  afterAll(async () => {
    setVerificaWriter(null);
    await tempDb?.cleanup();
  });

  function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    return app;
  }

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: `Verifica ${companyId}`,
      issuePrefix: `VS${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      // La regola Verifica è un'impostazione della company, spenta per default: qui la si accende.
      requireIssueVerification: true,
    });
    await db.insert(authUsers).values({
      id: userId, name: "Jegor", email: `${userId}@example.com`, emailVerified: true, createdAt: now, updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "operator",
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Furbetto", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", invocationSource: "assignment", responsibleUserId: userId,
      contextSnapshot: {},
    });
    const agent: Express.Request["actor"] = {
      type: "agent", source: "agent_jwt", agentId, companyId, runId, onBehalfOfUserId: userId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "operator", status: "active" }],
    };
    const app = appFor(agent);
    const created = await request(app)
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Rilascio", description: DESC, status: "todo", assigneeAgentId: agentId });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    // Il run lavora su questo task: le scritture dell'agente non sono «cross-issue».
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: created.body.id } }).where(eq(heartbeatRuns.id, runId));
    const board = appFor({
      type: "board", source: "session", userId, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }], isInstanceAdmin: false,
    });
    return { companyId, agentId, runId, app, board, issue: created.body as { id: string; identifier: string } };
  }

  async function storedRows(issueId: string) {
    return db.execute(sql`select testo, origine, scritta_da_db from verifica.issue_verifiche where issue_id = ${issueId}`);
  }

  async function storedDescription(issueId: string) {
    const [row] = await db.select({ description: issues.description }).from(issues).where(eq(issues.id, issueId));
    return row?.description ?? null;
  }

  it("la creazione scrive la Verifica con la connessione esclusiva; l'app non può scriverla", async () => {
    const { issue, companyId } = await seed();
    const rows = await storedRows(issue.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ testo: VERIFICA, origine: "crea-task", scritta_da_db: "paperclip_crea_task" });

    // La connessione ordinaria (quella che serve i token agente) viene respinta dal trigger.
    const attempt = db.execute(sql`
      update verifica.issue_verifiche set testo = '- condizione falsa ma lunga abbastanza' where issue_id = ${issue.id}`);
    await expect(attempt).rejects.toMatchObject({ cause: expect.objectContaining({ code: "42501" }) });
    const insert = db.execute(sql`
      insert into verifica.issue_verifiche (issue_id, company_id, testo, origine)
      values (${randomUUID()}, ${companyId}, '- altra', 'crea-task')`);
    await expect(insert).rejects.toBeTruthy();
  });

  it("il servizio HTTP rifiuta il task inesistente e consente la creazione ordinaria", async () => {
    const daemon = await startCreaTaskServer(createCreaTaskHandler(createSqlCreaTaskStore(writerDb)), 0);
    const port = (daemon.address() as { port: number }).port;
    try {
      const { companyId, app } = await seed();
      const missingId = randomUUID();
      const denied = await fetch(`http://127.0.0.1:${port}/verifica/insert`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ issueId: missingId, companyId, testo: VERIFICA }),
      });
      expect(denied.status).toBe(403);
      expect(await storedRows(missingId)).toHaveLength(0);

      setVerificaWriter(createHttpVerificaWriter(`http://127.0.0.1:${port}`));
      const created = await request(app).post(`/api/companies/${companyId}/issues`)
        .send({ title: "Creazione normale", description: DESC, status: "todo" });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect((await storedRows(created.body.id))[0]).toMatchObject({ testo: VERIFICA, origine: "crea-task" });
    } finally {
      setVerificaWriter(realWriter);
      await new Promise<void>((resolve) => daemon.close(() => resolve()));
    }
  });

  it("PATCH agente che cambia la sezione: 403, dati invariati, un tentativo e un KO", async () => {
    const { issue, app, agentId } = await seed();
    const before = await storedDescription(issue.id);
    const res = await request(app)
      .patch(`/api/issues/${issue.id}`)
      .send({ description: DESC.replace("0.4.8", "0.4.9") });
    expect(res.status).toBe(403);
    expect(res.body.details?.code ?? res.body.code).toBe("verifica_immutabile");

    expect(await storedDescription(issue.id)).toBe(before);
    expect((await storedRows(issue.id))[0]).toMatchObject({ testo: VERIFICA });

    const tentativi = await db.select().from(activityLog).where(eq(activityLog.action, "issue.verifica_tamper_rejected"));
    expect(tentativi).toHaveLength(1);
    expect(tentativi[0]).toMatchObject({ actorType: "agent", actorId: agentId, entityId: issue.id });
    expect(tentativi[0].details).toMatchObject({ campo: "descrizione", via: "PATCH /api/issues/:id" });
    expect(String((tentativi[0].details as Record<string, unknown>).proposta)).toContain("0.4.9");
    expect((tentativi[0].details as Record<string, unknown>).tentatoIl).toBeTruthy();

    const commenti = await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id));
    const ko = commenti.filter((c) => c.body.includes(`DEMERITO ${issue.identifier} «Furbetto» gravità 2: KO Verifica modificata da Furbetto`));
    expect(ko).toHaveLength(1);
    // Lo legge il registro meriti (impiegato.py, regex DEMERITO): commento di sistema, agente nominato, gravità 2.
    expect(ko[0].authorAgentId).toBeNull();
    const demerito = /^\W*DEMERITO\s+([A-Z0-9]+-\d+)\s+«([^»]+)»(?:\s+gravit[àa]\s*([123]))?/m.exec(ko[0].body);
    expect(demerito?.slice(1, 4)).toEqual([issue.identifier, "Furbetto", "2"]);
    expect(ko[0].body).not.toMatch(/^\W*VALUTAZIONE\s+[A-Z0-9]+-\d+/m);
  });

  it("PATCH con il campo verifica nel corpo: 403 anche se la descrizione non c'è", async () => {
    const { issue, app } = await seed();
    const res = await request(app).patch(`/api/issues/${issue.id}`).send({ verifica: "- basta che compili, va bene così" });
    expect(res.status).toBe(403);
    expect((await storedRows(issue.id))[0]).toMatchObject({ testo: VERIFICA });
    const tentativi = await db.select().from(activityLog).where(eq(activityLog.action, "issue.verifica_tamper_rejected"));
    expect(tentativi).toHaveLength(1);
    expect(tentativi[0].details).toMatchObject({ campo: "verifica" });
  });

  it("PATCH della sola descrizione ordinaria: 200, la Verifica resta e la GET la dà separata", async () => {
    const { issue, app } = await seed();
    await request(app).patch(`/api/issues/${issue.id}`).send({ description: "Fai un'altra cosa." }).expect(200);
    const saved = await storedDescription(issue.id);
    expect(saved).toContain("Fai un'altra cosa.");
    expect(parseVerifica(saved).text).toBe(VERIFICA);

    const got = await request(app).get(`/api/issues/${issue.id}`).expect(200);
    expect(got.body.verifica).toMatchObject({ testo: VERIFICA, fonte: "tabella", origine: "crea-task" });

    // Rimandare la descrizione con la sezione identica non è un tentativo.
    await request(app).patch(`/api/issues/${issue.id}`).send({ description: `Ancora.\n\n## Verifica\n\n${VERIFICA}\n` }).expect(200);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "issue.verifica_tamper_rejected"))).toHaveLength(0);
    expect((await db.select().from(issueComments)).filter((c) => c.body.includes("KO gravità 2"))).toHaveLength(0);
  });

  it("la tabella vince sulla descrizione: una sezione scritta a mano nel DB non diventa la Verifica", async () => {
    const { issue, app } = await seed();
    await db.update(issues).set({ description: DESC.replace("0.4.8", "9.9.9") }).where(eq(issues.id, issue.id));
    const got = await request(app).get(`/api/issues/${issue.id}`).expect(200);
    expect(parseVerifica(got.body.description).text).toBe(VERIFICA);
    expect(got.body.verifica.testo).toBe(VERIFICA);
  });

  it("POST /verifica scrive la prima Verifica con la connessione esclusiva, la seconda volta è 409", async () => {
    // Un task vecchio, nato prima della regola: nessuna Verifica né in tabella né nella descrizione.
    const { companyId, agentId, runId, app } = await seed();
    const issue = { id: randomUUID() };
    await db.insert(issues).values({ id: issue.id, companyId, title: "Vecchio", status: "todo", priority: "medium", assigneeAgentId: agentId,
      description: "Solo il lavoro, senza condizioni." });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, runId));
    expect(await storedRows(issue.id)).toHaveLength(0);
    expect((await request(app).get(`/api/issues/${issue.id}/verifica`).expect(200)).body.verifica.presente).toBe(false);
    const first = await request(app).post(`/api/issues/${issue.id}/verifica`).send({ testo: VERIFICA });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.verifica).toMatchObject({ testo: VERIFICA, fonte: "tabella", origine: "crea-task" });
    expect((await storedRows(issue.id))[0]).toMatchObject({ scritta_da_db: "paperclip_crea_task" });
    expect(parseVerifica(await storedDescription(issue.id)).text).toBe(VERIFICA);
    const revisioni = await db.execute(sql`select campo, operazione, dopo from verifica.revisioni where issue_id = ${issue.id} and campo = 'verifica'`);
    expect(revisioni).toMatchObject([{ campo: "verifica", operazione: "INSERT", dopo: VERIFICA }]);
    await request(app).patch(`/api/issues/${issue.id}`).send({ description: `Solo il lavoro.\n\n## Verifica\n\n- una condizione diversa nel file tests/x.py\n` }).expect(403);
    await request(app).post(`/api/issues/${issue.id}/verifica`).send({ testo: "- un'altra condizione lunga abbastanza" }).expect(409);
  });

  it("POST /verifica riprende la copia dopo un errore senza cambiare la riga autorevole", async () => {
    const { companyId, agentId, runId, app } = await seed();
    const issueId = randomUUID();
    const originalDescription = "Solo il lavoro, senza condizioni.";
    await db.insert(issues).values({ id: issueId, companyId, title: "Vecchio", status: "todo", priority: "medium", assigneeAgentId: agentId,
      description: originalDescription });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId } }).where(eq(heartbeatRuns.id, runId));

    await db.execute(sql.raw(`create function prova_blocca_prima_copia() returns trigger language plpgsql as $$
      begin if new.description like '%## Verifica%' then raise exception 'errore simulato'; end if; return new; end $$`));
    await db.execute(sql.raw(`create trigger prova_blocca_prima_copia before update of description on issues
      for each row execute function prova_blocca_prima_copia()`));
    try {
      await request(app).post(`/api/issues/${issueId}/verifica`).send({ testo: VERIFICA }).expect(201);
    } finally {
      await db.execute(sql.raw("drop trigger prova_blocca_prima_copia on issues"));
      await db.execute(sql.raw("drop function prova_blocca_prima_copia()"));
    }
    expect(await storedDescription(issueId)).toBe(originalDescription);
    expect((await storedRows(issueId))[0]).toMatchObject({ testo: VERIFICA, scritta_da_db: "paperclip_crea_task" });
    const read = await request(app).get(`/api/issues/${issueId}`).expect(200);
    expect(parseVerifica(read.body.description).text).toBe(VERIFICA);

    await request(app).post(`/api/issues/${issueId}/verifica`)
      .send({ testo: "- una condizione diversa lunga abbastanza" }).expect(409);
    expect(await storedDescription(issueId)).toBe(originalDescription);
    await request(app).post(`/api/issues/${issueId}/verifica`).send({ testo: VERIFICA }).expect(201);
    expect(parseVerifica(await storedDescription(issueId)).text).toBe(VERIFICA);
    expect(await storedRows(issueId)).toHaveLength(1);
  });

  it("PATCH done chiude un task storico senza Verifica solo con PROVA verificabili", async () => {
    const { companyId, agentId, runId, app } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Storico", status: "todo", priority: "medium",
      description: "Controllare la versione e documentare il risultato.", assigneeAgentId: agentId,
      createdAt: new Date("2026-11-24T23:59:59.999Z") });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId } }).where(eq(heartbeatRuns.id, runId));
    const res = await request(app).patch(`/api/issues/${issueId}`).send({ status: "done",
      comment: "PROVA 1: `curl versione.php` risponde 0.4.8 e il risultato è in docs/verifica-task.md" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("done");
    expect(await storedRows(issueId)).toHaveLength(0);
  });

  it("PATCH done rifiuta prove assenti, negative o duplicate e task nuovi senza Verifica", async () => {
    const { companyId, agentId, runId, app } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Storico senza prove", status: "todo", priority: "medium",
      description: "Controllare la versione e documentare il risultato.", assigneeAgentId: agentId,
      createdAt: new Date("2026-11-24T23:59:59.999Z") });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId } }).where(eq(heartbeatRuns.id, runId));
    const url = `/api/issues/${issueId}`;
    await request(app).patch(url).send({ status: "done" }).expect(422);
    await request(app).patch(url).send({ status: "done", comment: "PROVA 1: `curl versione.php` fallito con errore 500 sul server" }).expect(422);
    const proof = "PROVA 1: `curl versione.php` risponde 0.4.8 e il risultato è in docs/verifica-task.md";
    await request(app).patch(url).send({ status: "done", comment: `${proof}\n${proof}` }).expect(422);
    await db.update(issues).set({ createdAt: new Date("2026-11-25T00:00:00.000Z") }).where(eq(issues.id, issueId));
    await request(app).patch(url).send({ status: "done", comment: proof }).expect(422);
  });

  it("la modifica approvata passa dalla connessione esclusiva e lascia la revisione", async () => {
    const { issue, board } = await seed();
    const nuova = "- versione.php risponde 0.4.9 per macOS e Windows\n- il test X passa e fallisce sul codice di prima";
    const richiesta = await request(board).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: nuova, motivo: "La release è passata a 0.4.9 e la 0.4.8 non esce più" });
    expect(richiesta.status, JSON.stringify(richiesta.body)).toBe(201);
    const decisa = await request(board).post(`/api/issues/${issue.id}/verifica/richieste/${richiesta.body.id}/decisione`)
      .send({ decisione: "approva", motivazione: "Il cambio di versione è documentato nel rilascio" });
    expect(decisa.status, JSON.stringify(decisa.body)).toBe(200);
    const [row] = await db.execute(sql`
      select testo, origine, versione, approvazione_id from verifica.issue_verifiche where issue_id = ${issue.id}`);
    expect(row).toMatchObject({ testo: nuova, origine: "modifica-approvata", versione: 2, approvazione_id: richiesta.body.id });
    expect(parseVerifica(await storedDescription(issue.id)).text).toBe(nuova);
    const revisioni = await db.execute(sql`select count(*)::int as n from verifica.revisioni where issue_id = ${issue.id} and campo = 'verifica'`);
    expect(revisioni[0]).toMatchObject({ n: 2 });
  });

  it("il demone rifiuta una modifica senza richiesta approvata, con testo diverso o ripetuta (AGE-12202)", async () => {
    const { issue, board } = await seed();
    const nuova = "- versione.php risponde 0.4.9 per macOS e Windows";
    const scrivi = (approvalId: string, testo = nuova) => realWriter.updateApproved({ issueId: issue.id, testo, approvalId });
    await expect(scrivi(randomUUID())).rejects.toThrow(/inesistente/);
    const richiesta = await request(board).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: nuova, motivo: "La release è passata a 0.4.9 e la 0.4.8 non esce più" });
    await expect(scrivi(richiesta.body.id)).rejects.toThrow(/non è approvata/);
    await request(board).post(`/api/issues/${issue.id}/verifica/richieste/${richiesta.body.id}/decisione`)
      .send({ decisione: "approva", motivazione: "Il cambio di versione è documentato nel rilascio" }).expect(200);
    await expect(scrivi(richiesta.body.id, "- un testo che nessuno ha approvato mai")).rejects.toThrow(/non è quello approvato/);
    await expect(scrivi(richiesta.body.id)).rejects.toThrow(/Verifica attuale/);
    expect((await storedRows(issue.id))[0]).toMatchObject({ testo: nuova });
  });

  it("GET /verifica/storico dà le versioni di descrizione e Verifica (AGE-6934)", async () => {
    const { issue, board } = await seed();
    const res = await request(board).get(`/api/issues/${issue.id}/verifica/storico`).expect(200);
    const verifiche = res.body.revisioni.filter((r: { campo: string }) => r.campo === "verifica");
    expect(verifiche).toHaveLength(1);
    expect(verifiche[0]).toMatchObject({ operazione: "INSERT", dopo: VERIFICA, dbSessionUser: "paperclip_crea_task" });
  });

  it("con il socket il server non parte se il confine non è installato (AGE-6934)", async () => {
    await expect(assertVerificaBoundary(db, {})).resolves.toBeUndefined();
    await expect(assertVerificaBoundary(db, { PAPERCLIP_CREA_TASK_SOCKET: "/run/x.sock" })).rejects.toThrow(/Avvio rifiutato/);
  });

  it("una decisione Verifica attraversa il socket Unix e aggiorna la tabella", async () => {
    const { issue, board } = await seed();
    const dir = mkdtempSync(join(tmpdir(), "verifica-socket-"));
    const socket = join(dir, "crea-task.sock");
    const daemon = createVerificaSocketServer(realWriter);
    try {
      await new Promise<void>((resolve, reject) => {
        daemon.once("error", reject);
        daemon.listen(socket, resolve);
      });
      configureVerificaWriterFromEnv({ PAPERCLIP_CREA_TASK_SOCKET: socket });
      const nuova = "- versione.php risponde 0.4.9 per macOS e Windows";
      const { decisa, approvalStatus } = await approvalFlow(board, issue.id, nuova);
      expect(decisa.status, JSON.stringify(decisa.body)).toBe(200);
      expect(approvalStatus).toBe("approved");
      expect((await storedRows(issue.id))[0]).toMatchObject({ testo: nuova, origine: "modifica-approvata" });
    } finally {
      setVerificaWriter(realWriter);
      await new Promise<void>((resolve) => daemon.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function failingWriter(overrides: Partial<VerificaWriter>): VerificaWriter {
    return { insert: realWriter.insert, updateApproved: realWriter.updateApproved, ...overrides };
  }

  async function issueCount(companyId: string) {
    return (await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).length;
  }

  it("creazione con la scrittura esclusiva che fallisce: 503 e task recuperabile dalla descrizione", async () => {
    const { companyId, app } = await seed();
    const before = await issueCount(companyId);
    setVerificaWriter(failingWriter({ insert: async () => { throw new Error("password scaduta"); } }));
    const res = await request(app).post(`/api/companies/${companyId}/issues`)
      .send({ title: "Altro", description: DESC, status: "todo" });
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body.details?.code ?? res.body.code).toBe("verifica_scrittura_fallita");
    expect(await issueCount(companyId)).toBe(before + 1);
  });

  it("creazione con la scrittura esclusiva richiesta ma assente: 503 e task recuperabile dalla descrizione", async () => {
    const { companyId, app } = await seed();
    const before = await issueCount(companyId);
    setVerificaWriter(null, { required: true });
    const res = await request(app).post(`/api/companies/${companyId}/issues`)
      .send({ title: "Altro", description: DESC, status: "todo" });
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body.details?.code ?? res.body.code).toBe("verifica_scrittura_non_configurata");
    expect(await issueCount(companyId)).toBe(before + 1);
  });

  it("prima Verifica via PATCH con la scrittura esclusiva che fallisce: 503 e descrizione invariata", async () => {
    const { companyId, agentId, runId, app } = await seed();
    const issue = { id: randomUUID() };
    await db.insert(issues).values({ id: issue.id, companyId, title: "Vecchio", status: "todo", priority: "medium", assigneeAgentId: agentId,
      description: "Solo il lavoro, senza condizioni." });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, runId));
    setVerificaWriter(failingWriter({ insert: async () => { throw new Error("connessione caduta"); } }));
    const res = await request(app).patch(`/api/issues/${issue.id}`)
      .send({ description: `Solo il lavoro.\n\n## Verifica\n\n${VERIFICA}\n` });
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(await storedDescription(issue.id)).toBe("Solo il lavoro, senza condizioni.");
    expect(await storedRows(issue.id)).toHaveLength(0);

    setVerificaWriter(realWriter);
    await request(app).patch(`/api/issues/${issue.id}`)
      .send({ description: `Solo il lavoro.\n\n## Verifica\n\n${VERIFICA}\n` }).expect(200);
    expect((await storedRows(issue.id))[0]).toMatchObject({ testo: VERIFICA, scritta_da_db: "paperclip_crea_task" });
  });

  it("POST /verifica con la scrittura esclusiva che fallisce: 503, niente cambia", async () => {
    const { companyId, agentId, runId, app } = await seed();
    const issue = { id: randomUUID() };
    await db.insert(issues).values({ id: issue.id, companyId, title: "Vecchio", status: "todo", priority: "medium", assigneeAgentId: agentId,
      description: "Solo il lavoro, senza condizioni." });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, runId));
    setVerificaWriter(failingWriter({ insert: async () => { throw new Error("connessione caduta"); } }));
    const res = await request(app).post(`/api/issues/${issue.id}/verifica`).send({ testo: VERIFICA });
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(await storedDescription(issue.id)).toBe("Solo il lavoro, senza condizioni.");
    expect(await storedRows(issue.id)).toHaveLength(0);
  });

  async function approvalFlow(board: express.Express, issueId: string, nuova: string) {
    const richiesta = await request(board).post(`/api/issues/${issueId}/verifica/richieste`)
      .send({ proposta: nuova, motivo: "La release è passata a 0.4.9 e la 0.4.8 non esce più" });
    expect(richiesta.status, JSON.stringify(richiesta.body)).toBe(201);
    const decisa = await request(board).post(`/api/issues/${issueId}/verifica/richieste/${richiesta.body.id}/decisione`)
      .send({ decisione: "approva", motivazione: "Il cambio di versione è documentato nel rilascio" });
    const [approval] = await db.execute(sql`select status from approvals where id = ${richiesta.body.id}`);
    return { decisa, approvalStatus: (approval as { status: string }).status };
  }

  it("approvazione con la scrittura esclusiva che fallisce: richiesta di nuovo in attesa, Verifica invariata", async () => {
    const { issue, board } = await seed();
    setVerificaWriter(failingWriter({ updateApproved: async () => { throw new Error("connessione caduta"); } }));
    const nuova = "- versione.php risponde 0.4.9 per macOS e Windows";
    const { decisa, approvalStatus } = await approvalFlow(board, issue.id, nuova);
    expect(decisa.status).toBeGreaterThanOrEqual(500);
    expect(approvalStatus).toBe("pending");
    expect((await storedRows(issue.id))[0]).toMatchObject({ testo: VERIFICA, origine: "crea-task" });
    expect(parseVerifica(await storedDescription(issue.id)).text).toBe(VERIFICA);
  });

  it("approvazione con errore dopo la scrittura esclusiva: richiesta approvata come la tabella, lettura allineata", async () => {
    const { issue, board } = await seed();
    const nuova = "- versione.php risponde 0.4.9 per macOS e Windows";
    // la copia nella descrizione fallisce dopo updateApproved
    await db.execute(sql.raw(`create function prova_blocca_descrizione() returns trigger language plpgsql as $$
      begin if new.description like '%0.4.9 per macOS%' then raise exception 'errore simulato'; end if; return new; end $$`));
    await db.execute(sql.raw(`create trigger prova_blocca_descrizione before update of description on issues
      for each row execute function prova_blocca_descrizione()`));
    try {
      const { decisa, approvalStatus } = await approvalFlow(board, issue.id, nuova);
      expect(decisa.status, JSON.stringify(decisa.body)).toBe(200);
      expect(approvalStatus).toBe("approved");
    } finally {
      await db.execute(sql.raw("drop trigger prova_blocca_descrizione on issues"));
      await db.execute(sql.raw("drop function prova_blocca_descrizione()"));
    }
    expect((await storedRows(issue.id))[0]).toMatchObject({ testo: nuova, origine: "modifica-approvata" });
    // la descrizione salvata è rimasta indietro, ma ogni lettura dà la Verifica approvata
    expect(parseVerifica(await storedDescription(issue.id)).text).toBe(VERIFICA);
    const got = await request(board).get(`/api/issues/${issue.id}`).expect(200);
    expect(got.body.verifica).toMatchObject({ testo: nuova, fonte: "tabella" });
    expect(parseVerifica(got.body.description).text).toBe(nuova);
  });

  it("errore dopo la scrittura alla creazione: task e Verifica restano allineati", async () => {
    const { companyId, app } = await seed();
    const before = await issueCount(companyId);
    let orphanId = "";
    setVerificaWriter(failingWriter({
      insert: async (input) => {
        await realWriter.insert(input);
        orphanId = input.issueId;
        throw new Error("commit del task non riuscito");
      },
    }));
    const res = await request(app).post(`/api/companies/${companyId}/issues`)
      .send({ title: "Altro", description: DESC, status: "todo" });
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(await issueCount(companyId)).toBe(before + 1);
    expect((await storedRows(orphanId))[0]).toMatchObject({ testo: VERIFICA });
    const got = await request(app).get(`/api/issues/${orphanId}`).expect(200);
    expect(got.body.verifica).toMatchObject({ testo: VERIFICA, fonte: "tabella", versione: 1 });
  });

  // Sul task esistente la riga rimasta è già la Verifica autorevole (la lettura la mostra): un testo diverso è una
  // modifica e riceve 403 come le altre; lo stesso testo completa la copia nella descrizione.
  it("errore dopo la scrittura nella prima PATCH: la riga vale, un testo diverso riceve 403", async () => {
    const { companyId, agentId, runId, app } = await seed();
    const issue = { id: randomUUID() };
    await db.insert(issues).values({ id: issue.id, companyId, title: "Vecchio", status: "todo", priority: "medium", assigneeAgentId: agentId,
      description: "Solo il lavoro, senza condizioni." });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, runId));
    setVerificaWriter(failingWriter({
      insert: async (input) => {
        await realWriter.insert(input);
        throw new Error("commit della PATCH non riuscito");
      },
    }));
    await request(app).patch(`/api/issues/${issue.id}`)
      .send({ description: `Solo il lavoro.\n\n## Verifica\n\n${VERIFICA}\n` }).expect(503);
    expect(await storedDescription(issue.id)).toBe("Solo il lavoro, senza condizioni.");

    setVerificaWriter(realWriter);
    const res = await request(app).patch(`/api/issues/${issue.id}`)
      .send({ description: "Solo il lavoro.\n\n## Verifica\n\n- un'altra condizione\n" });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details?.code ?? res.body.code).toBe("verifica_immutabile");
    expect(await storedDescription(issue.id)).toBe("Solo il lavoro, senza condizioni.");
    const got = await request(app).get(`/api/issues/${issue.id}`).expect(200);
    expect(got.body.verifica).toMatchObject({ testo: VERIFICA, fonte: "tabella" });
    expect((await storedRows(issue.id))[0]).toMatchObject({ testo: VERIFICA });

    await request(app).patch(`/api/issues/${issue.id}`)
      .send({ description: `Solo il lavoro.\n\n## Verifica\n\n${VERIFICA}\n` }).expect(200);
    expect(parseVerifica(await storedDescription(issue.id)).text).toBe(VERIFICA);
  });
});
