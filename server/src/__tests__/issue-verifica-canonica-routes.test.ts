// AGE-6934: Verifica canonica attraverso l'API, con il ruolo dell'app non superuser (solo lettura su verifica.*) e
// la connessione paperclip_crea_task. Prima scrittura e modifica diretta via descrizione → 4xx; passa solo la
// creazione valida (canonico scritto dal trigger di nascita nella transazione del task) o il cambio approvato da un vendor diverso, con decisione, canonico e storico in una transazione.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  applyVerificaBoundary,
  approvals,
  companies,
  createDb,
  creaTaskConnectionString,
  ensureCreaTaskRole,
  heartbeatRuns,
  issueVerifiche,
  issues,
  scramSha256Verifier,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-test-home";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-test-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

vi.mock("../services/issue-assignment-wakeup.js", () => ({
  queueIssueAssignmentWakeup: vi.fn(),
}));

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

const VERIFICA = "- il comando `pnpm test` passa con 0 test falliti\n- la pagina /stato risponde 200 con versione 1.2.3";
const NUOVA = "- il comando `pnpm test` passa con 0 test falliti\n- la pagina /stato risponde 200 con versione 1.2.4";
const DESC = `Fai la cosa.\n\n## Verifica\n\n${VERIFICA}\n\n## Note\nniente`;
const MOTIVO = "la versione pubblicata è la 1.2.4: la 1.2.3 è stata ritirata ieri";
const APP_ROLE = "paperclip_app_prova_api";

describePostgres("Verifica canonica via API (AGE-6934)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let admin: Db;
  let db: Db;
  let creaTask: Db;
  let setCreaTaskDb: (db: Db | null) => void;
  let companyId: string;
  let claude: string;
  let claudeBis: string;
  let codex: string;
  let n = 0;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-verifica-api-");
    admin = createDb(database.connectionString);
    const appPassword = randomUUID();
    await admin.execute(sql.raw(`CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER PASSWORD '${scramSha256Verifier(appPassword)}'`));
    for (const statement of [
      `GRANT ALL ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`,
      `GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`,
      `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${APP_ROLE}`,
    ]) await admin.execute(sql.raw(statement));
    await applyVerificaBoundary(database.connectionString, APP_ROLE);
    const creaPassword = randomUUID();
    await ensureCreaTaskRole(database.connectionString, creaPassword);
    const appUrl = new URL(database.connectionString);
    appUrl.username = APP_ROLE;
    appUrl.password = appPassword;
    db = createDb(appUrl.toString());
    creaTask = createDb(creaTaskConnectionString(database.connectionString, creaPassword));
    ({ setCreaTaskDb } = await import("../services/verifica-crea-task.js"));
    setCreaTaskDb(creaTask);
    // Moduli grandi caricati qui, non a freddo dentro il primo test (limite di 15 s per test).
    await Promise.all([import("../services/issues.js"), import("../routes/issues.js"), import("../middleware/index.js")]);

    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Verifica", issuePrefix: "VER" });
    [claude, claudeBis, codex] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(agents).values([
      { id: claude, companyId, name: "Claude", role: "engineer", adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5" } },
      { id: claudeBis, companyId, name: "Claude bis", role: "engineer", adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } },
      { id: codex, companyId, name: "Codex", role: "engineer", adapterType: "codex_local", adapterConfig: { model: "gpt-6-sol" } },
    ]);
  }, 180_000);

  afterAll(async () => {
    setCreaTaskDb?.(null);
    await database?.cleanup();
  });

  async function app(actor: Express.Request["actor"]) {
    const [{ issueRoutes }, { errorHandler }] = await Promise.all([import("../routes/issues.js"), import("../middleware/index.js")]);
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    server.use("/api", issueRoutes(db, {} as never));
    server.use(errorHandler);
    return server;
  }

  const board = () => app({ type: "board", userId: "board-user", companyIds: [companyId], source: "local_implicit", isInstanceAdmin: true });
  // Le scritture di un agente arrivano dentro un suo heartbeat run sul task (vincolo cross-issue del server).
  async function agent(agentId: string, issueId?: string) {
    const runId = issueId
      ? (await db.insert(heartbeatRuns).values({ companyId, agentId, contextSnapshot: { issueId } }).returning())[0]!.id
      : undefined;
    return app({ type: "agent", agentId, companyId, runId, source: "agent_jwt" } as Express.Request["actor"]);
  }

  async function creaConVerifica(description = DESC) {
    const { issueService } = await import("../services/issues.js");
    n += 1;
    return issueService(db).create(companyId, {
      title: `Task ${n}`,
      description,
      status: "todo",
      assigneeAgentId: claude,
      createdByAgentId: claude,
    } as never);
  }

  async function canonico(issueId: string) {
    return db.select().from(issueVerifiche).where(eq(issueVerifiche.issueId, issueId)).then((rows) => rows[0] ?? null);
  }

  it("il ruolo dell'app non scrive la Verifica: permission denied anche se lo prova direttamente", async () => {
    const issue = await creaConVerifica();
    await expect(db.update(issueVerifiche).set({ testo: NUOVA }).where(eq(issueVerifiche.issueId, issue.id)))
      .rejects.toMatchObject({ cause: expect.objectContaining({ code: "42501" }) });
    expect((await canonico(issue.id))?.testo).toBe(VERIFICA);
  });

  it("alla creazione task, Verifica canonica e storico nascono dalla connessione crea-task, nella stessa transazione", async () => {
    const issue = await creaConVerifica();
    expect(await canonico(issue.id)).toMatchObject({
      testo: VERIFICA,
      origine: "creazione",
      versione: 1,
      scrittaDaDb: "paperclip_crea_task",
      scrittaPerAgenteId: claude,
    });
    const nascita = await db.execute<{ campo: string; txid: string; attore_dichiarato: string | null; db_session_user: string }>(sql`
      SELECT campo, txid::text, attore_dichiarato, db_session_user FROM verifica.revisioni
      WHERE issue_id = ${issue.id} AND operazione = 'INSERT' ORDER BY id`);
    expect([...nascita].map((r) => r.campo)).toEqual(["descrizione", "verifica"]);
    expect([...nascita].map((r) => r.db_session_user)).toEqual(["paperclip_crea_task", "paperclip_crea_task"]);
    expect(nascita[0]!.txid).toBe(nascita[1]!.txid);
    expect(nascita[1]!.attore_dichiarato).toBe(`agent:${claude}`);
    const res = await request(await agent(claude)).get(`/api/issues/${issue.id}/verifica`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.verifica).toMatchObject({ presente: true, testo: VERIFICA });
  });

  it("via API (POST) un task con Verifica nasce da crea-task anche con la coda di risposta rapida", async () => {
    const created = await request(await board())
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Da route", description: DESC.replace("Fai la cosa.", "Da route."), status: "todo", assigneeAgentId: claude });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(await canonico(created.body.id)).toMatchObject({ testo: VERIFICA, origine: "creazione", scrittaDaDb: "paperclip_crea_task" });
  });

  it("senza crea-task un task con Verifica non nasce (503) e l'app non lo inserisce da sola (42501); senza Verifica sì", async () => {
    setCreaTaskDb(null);
    try {
      await expect(creaConVerifica(DESC.replace("Fai la cosa.", "Senza confine."))).rejects.toMatchObject({ status: 503 });
      const { issueService } = await import("../services/issues.js");
      const senza = await issueService(db).create(companyId, { title: "Senza confine, senza Verifica", description: "Fai.", status: "todo" } as never);
      expect(await canonico(senza.id)).toBeNull();
    } finally {
      setCreaTaskDb(creaTask);
    }
    expect(await db.select().from(issues).where(eq(issues.description, DESC.replace("Fai la cosa.", "Senza confine.")))).toHaveLength(0);
    await expect(db.insert(issues).values({ companyId, title: "Aggira", status: "todo", description: DESC.replace("Fai la cosa.", "Aggira.") }))
      .rejects.toMatchObject({ cause: expect.objectContaining({ code: "42501" }) });
    expect(await db.select().from(issues).where(eq(issues.title, "Aggira"))).toHaveLength(0);
  });

  it("una transazione dell'app passata a create per un task con Verifica è rifiutata prima dell'INSERT", async () => {
    const { issueService } = await import("../services/issues.js");
    await expect(db.transaction((tx) => issueService(db).create(companyId, {
      title: "Transazione sbagliata", description: DESC, status: "todo",
    } as never, tx))).rejects.toMatchObject({ status: 500 });
    expect(await db.select().from(issues).where(eq(issues.title, "Transazione sbagliata"))).toHaveLength(0);
  });

  it("sezione «## Verifica» vuota alla creazione: niente canonico e l'agente non chiude senza PROVA", async () => {
    const created = await request(await board())
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Vuota", description: "Fai la cosa.\n\n## Verifica\n\n## Note\nniente", status: "todo", assigneeAgentId: claude });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const issueId = created.body.id as string;
    expect(await canonico(issueId)).toBeNull();
    const client = await agent(claude, issueId);
    const state = await request(client).get(`/api/issues/${issueId}/verifica`);
    expect(state.body.verifica.presente).toBe(false);
    const chiusura = await request(client).patch(`/api/issues/${issueId}`).send({ status: "done", comment: "Fatto, tutto a posto." });
    expect(chiusura.status, JSON.stringify(chiusura.body)).toBe(422);
    expect(JSON.stringify(chiusura.body)).toContain("verifica_mancante_per_done");
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.status).toBe("todo");
  });

  it("errore dopo l'INSERT del task (etichetta inesistente) → 422 e nessun canonico né storico orfano", async () => {
    const verificaFallita = VERIFICA.replace("1.2.3", "6.6.6");
    const res = await request(await board()).post(`/api/companies/${companyId}/issues`).send({
      title: "Task con etichetta inesistente",
      description: DESC.replace(VERIFICA, verificaFallita),
      status: "todo",
      labelIds: [randomUUID()],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(await db.select().from(issues).where(eq(issues.title, "Task con etichetta inesistente"))).toHaveLength(0);
    expect(await db.select().from(issueVerifiche).where(eq(issueVerifiche.testo, verificaFallita))).toHaveLength(0);
    const storico = await db.execute(sql`SELECT 1 FROM verifica.revisioni WHERE dopo LIKE ${`%${verificaFallita}%`}`);
    expect([...storico]).toHaveLength(0);
  });

  it("importazione: task aperti e chiusi con Verifica hanno canonico e storico uguali alla descrizione", async () => {
    const { issueService } = await import("../services/issues.js");
    const chiusa = VERIFICA.replace("1.2.3", "8.8.8");
    const riga = (id: string, title: string, description: string, status: string) => ({
      id, ref: title, projectId: null, projectWorkspaceId: null, title, description, assigneeAgentId: null,
      status, priority: "medium", billingCode: null, assigneeAdapterOverrides: null, executionWorkspaceSettings: null,
      labelIds: [], monitorNotes: null, monitorScheduledBy: null,
    });
    const [aperto, chiuso] = [randomUUID(), randomUUID()];
    await issueService(db).importIssues(companyId, [
      riga(aperto, "Importato aperto", DESC, "todo"),
      riga(chiuso, "Importato chiuso", DESC.replace(VERIFICA, chiusa), "done"),
    ] as never);
    for (const [id, testo] of [[aperto, VERIFICA], [chiuso, chiusa]] as const) {
      const [task] = await db.select().from(issues).where(eq(issues.id, id));
      expect(task!.description).toContain(testo);
      expect(await canonico(id)).toMatchObject({ testo, origine: "creazione", versione: 1, scrittaDaDb: "paperclip_crea_task" });
      const storico = await request(await board()).get(`/api/issues/${id}/verifica/storico`);
      expect(storico.status, JSON.stringify(storico.body)).toBe(200);
      expect(storico.body.revisioni).toEqual(expect.arrayContaining([
        expect.objectContaining({ campo: "descrizione", operazione: "INSERT", dopo: task!.description }),
        expect.objectContaining({ campo: "verifica", operazione: "INSERT", dopo: testo, versione: 1 }),
      ]));
      const verifica = await request(await board()).get(`/api/issues/${id}/verifica`);
      expect(verifica.body.verifica).toMatchObject({ presente: true, testo });
    }
  });

  it("prima scrittura via descrizione → 422, da agente e da board", async () => {
    const { issueService } = await import("../services/issues.js");
    const issue = await issueService(db).create(companyId, { title: "Senza verifica", description: "Fai la cosa.", status: "todo", assigneeAgentId: claude } as never);
    for (const client of [await agent(claude, issue.id), await board()]) {
      const res = await request(client).patch(`/api/issues/${issue.id}`).send({ description: DESC });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(JSON.stringify(res.body)).toContain("verifica_prima_scrittura_diretta");
    }
    expect(await canonico(issue.id)).toBeNull();
    expect((await db.select().from(issues).where(eq(issues.id, issue.id)))[0]?.description).toBe("Fai la cosa.");
  });

  it("modifica diretta della Verifica via descrizione → 422; il resto della descrizione si cambia", async () => {
    const issue = await creaConVerifica();
    const client = await agent(claude, issue.id);
    const changed = await request(client).patch(`/api/issues/${issue.id}`).send({ description: DESC.replace("1.2.3", "1.2.4") });
    expect(changed.status, JSON.stringify(changed.body)).toBe(422);
    expect(JSON.stringify(changed.body)).toContain("verifica_immutabile");
    const removed = await request(client).patch(`/api/issues/${issue.id}`).send({ description: "Fai la cosa." });
    expect(removed.status).toBe(422);
    const other = await request(client).patch(`/api/issues/${issue.id}`).send({ description: DESC.replace("Fai la cosa.", "Fai meglio la cosa.") });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect((await canonico(issue.id))?.testo).toBe(VERIFICA);
  });

  it("una descrizione manipolata nel DB non cambia la Verifica: vale il canonico, anche per chiudere", async () => {
    const issue = await creaConVerifica();
    const manipolata = DESC.replace("1.2.3", "9.9.9");
    await db.update(issues).set({ description: manipolata }).where(eq(issues.id, issue.id));
    const client = await agent(claude, issue.id);
    const state = await request(client).get(`/api/issues/${issue.id}/verifica`);
    expect(state.body.verifica.testo).toBe(VERIFICA);
    const keep = await request(client).patch(`/api/issues/${issue.id}`).send({ description: manipolata.replace("Fai la cosa.", "Altro.") });
    expect(keep.status, JSON.stringify(keep.body)).toBe(422);
    expect(JSON.stringify(keep.body)).toContain("verifica_immutabile");
    const fix = await request(client).patch(`/api/issues/${issue.id}`).send({ description: DESC });
    expect(fix.status, JSON.stringify(fix.body)).toBe(200);
  });

  it("decisione dello stesso vendor → 403 e niente cambia", async () => {
    const issue = await creaConVerifica();
    const req = await request(await agent(claude)).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: NUOVA, motivo: MOTIVO, approvatoreAgentId: claudeBis });
    expect(req.status, JSON.stringify(req.body)).toBe(422);
    expect(JSON.stringify(req.body)).toContain("stesso_vendor");
    const ok = await request(await agent(claude)).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: NUOVA, motivo: MOTIVO, approvatoreAgentId: codex });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const same = await request(await agent(claudeBis)).post(`/api/issues/${issue.id}/verifica/richieste/${ok.body.id}/decisione`)
      .send({ decisione: "approva", motivazione: "va bene così, approvo la modifica proposta" });
    expect(same.status).toBe(403);
    expect((await canonico(issue.id))?.testo).toBe(VERIFICA);
    expect((await db.select().from(approvals).where(eq(approvals.id, ok.body.id)))[0]?.status).toBe("pending");
  });

  it("cambio approvato da un vendor diverso: canonico, descrizione, decisione e storico nella stessa transazione", async () => {
    const issue = await creaConVerifica();
    const richiesta = await request(await agent(claude)).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: NUOVA, motivo: MOTIVO, approvatoreAgentId: codex });
    expect(richiesta.status, JSON.stringify(richiesta.body)).toBe(201);
    const decisione = await request(await agent(codex)).post(`/api/issues/${issue.id}/verifica/richieste/${richiesta.body.id}/decisione`)
      .send({ decisione: "approva", motivazione: "la 1.2.3 non esiste più, la condizione va aggiornata" });
    expect(decisione.status, JSON.stringify(decisione.body)).toBe(200);

    expect(await canonico(issue.id)).toMatchObject({
      testo: NUOVA, versione: 2, origine: "modifica-approvata", approvazioneId: richiesta.body.id, motivo: MOTIVO,
      richiestaDaAgenteId: claude, aggiornataDaDb: "paperclip_crea_task",
    });
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row?.description).toContain(NUOVA);
    expect(row?.description).toContain("Fai la cosa.");
    expect((await db.select().from(approvals).where(eq(approvals.id, richiesta.body.id)))[0]?.status).toBe("approved");

    const storico = await request(await agent(claude)).get(`/api/issues/${issue.id}/verifica/storico`);
    expect(storico.status, JSON.stringify(storico.body)).toBe(200);
    expect(storico.body.issueId).toBe(issue.id);
    const verifica = storico.body.revisioni.find((r: { campo: string; operazione: string }) => r.campo === "verifica" && r.operazione === "UPDATE");
    expect(verifica).toMatchObject({
      prima: VERIFICA,
      dopo: NUOVA,
      motivo: MOTIVO,
      approvazioneId: richiesta.body.id,
      richiedenteAgenteId: claude,
      attoreDichiarato: `agent:${codex}`,
      dbSessionUser: "paperclip_crea_task",
      versione: 2,
    });
    expect(Date.parse(verifica.registrataIl)).not.toBeNaN();
    // Strada B: anche la nascita della descrizione è di crea-task; la modifica approvata è l'unico UPDATE.
    const descrizione = storico.body.revisioni.filter((r: { campo: string; dbSessionUser: string }) => r.campo === "descrizione" && r.dbSessionUser === "paperclip_crea_task");
    expect(descrizione.map((r: { operazione: string }) => r.operazione).sort()).toEqual(["INSERT", "UPDATE"]);
    const modificaDescrizione = descrizione.find((r: { operazione: string }) => r.operazione === "UPDATE");
    expect(modificaDescrizione.txid).toBe(verifica.txid);

    // la stessa richiesta non si decide due volte
    const again = await request(await agent(codex)).post(`/api/issues/${issue.id}/verifica/richieste/${richiesta.body.id}/decisione`)
      .send({ decisione: "approva", motivazione: "la 1.2.3 non esiste più, la condizione va aggiornata" });
    expect(again.status).toBe(409);
  });

  it("la prima Verifica di un task che non ce l'ha passa solo dalla richiesta approvata", async () => {
    const { issueService } = await import("../services/issues.js");
    const issue = await issueService(db).create(companyId, { title: "Da completare", description: "Fai la cosa.", status: "todo", assigneeAgentId: claude } as never);
    const richiesta = await request(await agent(claude)).post(`/api/issues/${issue.id}/verifica/richieste`)
      .send({ proposta: VERIFICA, motivo: MOTIVO, approvatoreAgentId: codex });
    expect(richiesta.status, JSON.stringify(richiesta.body)).toBe(201);
    expect(richiesta.body.attuale).toBeNull();
    const decisione = await request(await board()).post(`/api/issues/${issue.id}/verifica/richieste/${richiesta.body.id}/decisione`)
      .send({ decisione: "approva", motivazione: "condizioni chiare e controllabili da un altro" });
    expect(decisione.status, JSON.stringify(decisione.body)).toBe(200);
    expect(await canonico(issue.id)).toMatchObject({ testo: VERIFICA, versione: 1, origine: "modifica-approvata", approvazioneId: richiesta.body.id });
    expect((await db.select().from(issues).where(eq(issues.id, issue.id)))[0]?.description).toContain("## Verifica");
  });
});
