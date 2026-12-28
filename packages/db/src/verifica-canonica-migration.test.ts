// AGE-6934: migrazione 0336 (Verifica canonica anche per i task chiusi) e confine dei permessi con ruoli veri.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyPendingMigrations } from "./client.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";
import {
  applyVerificaBoundary,
  CREA_TASK_ROLE,
  CREA_TASK_SELECT_TABLES,
  creaTaskConnectionString,
  ensureCreaTaskRole,
  scramSha256Verifier,
} from "./verifica-boundary.js";

const migrationFile = "0336_verifica_canonica_storico.sql";
const migrationSql = await readFile(new URL(`./migrations/${migrationFile}`, import.meta.url), "utf8");
const migrationHash = createHash("sha256").update(migrationSql).digest("hex");
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

const VERIFICA = "- il comando `pnpm test` passa con 0 test falliti\n- la pagina /stato risponde 200 con versione 1.2.3";
const DESC = `Fai la cosa.\n\n## Verifica\n\n${VERIFICA}\n\n## Note\nniente`;
const NUOVA = "- il comando `pnpm test` passa con 0 test falliti\n- la pagina /stato risponde 200 con versione 1.2.4";

async function seedCompany(sql: postgres.Sql) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'Verifica', ${`V${randomUUID().slice(0, 4).toUpperCase()}`})`;
  await sql`INSERT INTO agents (id, company_id, name, role, adapter_type) VALUES (${agentId}, ${companyId}, 'Autore', 'engineer', 'process')`;
  return { companyId, agentId };
}

async function seedIssue(sql: postgres.Sql, companyId: string, agentId: string, status: string, description: string | null) {
  const id = randomUUID();
  await sql`INSERT INTO issues (id, company_id, title, status, description, created_by_agent_id)
    VALUES (${id}, ${companyId}, ${`Task ${status}`}, ${status}, ${description}, ${agentId})`;
  return id;
}

async function runMigrationAgain(sql: postgres.Sql, connectionString: string) {
  await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${migrationHash}`;
  await applyPendingMigrations(connectionString);
}

describePostgres("migrazione 0336: Verifica canonica di task aperti e chiusi", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let sql: postgres.Sql;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-verifica-0336-");
    sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
    await database?.cleanup();
  });

  it("copia la Verifica di task aperti e chiusi senza cambiare le descrizioni, e si può rilanciare", async () => {
    const { companyId, agentId } = await seedCompany(sql);
    // task nati prima della 0336: senza trigger di nascita, quindi senza canonico
    await sql`ALTER TABLE issues DISABLE TRIGGER issues_verifica_alla_nascita`;
    const aperto = await seedIssue(sql, companyId, agentId, "in_progress", DESC);
    const fatto = await seedIssue(sql, companyId, agentId, "done", DESC.replace("1.2.3", "9.9.9"));
    const annullato = await seedIssue(sql, companyId, agentId, "cancelled", DESC);
    const senza = await seedIssue(sql, companyId, agentId, "done", "nessuna sezione");
    const doppia = await seedIssue(sql, companyId, agentId, "done", `${DESC}\n\n## Verifica\n- altro`);
    await sql`ALTER TABLE issues ENABLE TRIGGER issues_verifica_alla_nascita`;
    const ids = [aperto, fatto, annullato, senza, doppia];
    const prima = await sql`SELECT id, description, status, updated_at FROM issues WHERE id IN ${sql(ids)} ORDER BY id`;

    await runMigrationAgain(sql, database.connectionString);

    const dopo = await sql`SELECT id, description, status, updated_at FROM issues WHERE id IN ${sql(ids)} ORDER BY id`;
    expect(dopo).toEqual(prima);
    const canonico = new Map(
      (await sql`SELECT issue_id, testo, origine, versione, scritta_per_agente_id FROM verifica.issue_verifiche WHERE issue_id IN ${sql(ids)}`)
        .map((r) => [r.issue_id as string, r]),
    );
    expect(canonico.get(aperto)).toMatchObject({ testo: VERIFICA, origine: "migrazione-0336", versione: 1, scritta_per_agente_id: agentId });
    expect(canonico.get(fatto)).toMatchObject({ testo: VERIFICA.replace("1.2.3", "9.9.9"), origine: "migrazione-0336" });
    expect(canonico.get(annullato)?.testo).toBe(VERIFICA);
    expect(canonico.get(doppia)?.testo).toBe(VERIFICA);
    expect(canonico.has(senza)).toBe(false);
    // il testo canonico è la sezione della descrizione, letta con la stessa regola del server
    for (const row of dopo) {
      const [{ testo }] = await sql`SELECT testo FROM verifica.estrai_sezione(${row.description as string})`;
      expect(canonico.get(row.id as string)?.testo ?? null).toBe(testo);
    }
    const anomalie = await sql`SELECT issue_id, motivo FROM verifica.da_ricontrollare WHERE issue_id IN ${sql(ids)}`;
    expect(anomalie).toEqual([{ issue_id: doppia, motivo: "piu_sezioni_verifica" }]);
    const storico = await sql`SELECT issue_id, campo, operazione, dopo, motivo FROM verifica.revisioni
      WHERE issue_id = ${fatto} ORDER BY id`;
    expect(storico).toEqual(expect.arrayContaining([
      expect.objectContaining({ campo: "descrizione", operazione: "MIGRAZIONE", dopo: DESC.replace("1.2.3", "9.9.9") }),
      expect.objectContaining({ campo: "verifica", operazione: "INSERT", dopo: VERIFICA.replace("1.2.3", "9.9.9") }),
    ]));

    const conteggi = async () => sql`SELECT
      (SELECT count(*)::int FROM verifica.issue_verifiche) AS canonici,
      (SELECT count(*)::int FROM verifica.revisioni) AS revisioni,
      (SELECT count(*)::int FROM verifica.da_ricontrollare) AS anomalie`;
    const primaDelRilancio = await conteggi();
    await runMigrationAgain(sql, database.connectionString);
    expect(await conteggi()).toEqual(primaDelRilancio);
  }, 60_000);

  it("la copia «migrazione-0336» non inventa: testo diverso dalla descrizione è rifiutato", async () => {
    const { companyId, agentId } = await seedCompany(sql);
    const id = await seedIssue(sql, companyId, agentId, "done", "senza sezione");
    await expect(sql`INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine)
      VALUES (${id}, ${companyId}, '- testo inventato lungo abbastanza', 'migrazione-0336')`)
      .rejects.toMatchObject({ code: "42501" });
  });
});

// Lette da crea-task oltre a CREA_TASK_SELECT_TABLES (GRANT a parte, per la decisione approvata e l'idempotenza).
const BASE_LETTURA = ["issues", "agents", "approvals", "issue_approvals", "issue_create_idempotency_keys"];

describePostgres("confine della Verifica con ruoli veri", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let admin: postgres.Sql;
  let app: postgres.Sql;
  let crea: postgres.Sql;
  const appRole = "paperclip_app_prova";
  let creaPassword: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-verifica-confine-");
    admin = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    const appPassword = randomUUID();
    await admin.unsafe(`CREATE ROLE ${appRole} LOGIN NOSUPERUSER PASSWORD '${scramSha256Verifier(appPassword)}'`);
    await admin.unsafe(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${appRole}`);
    await admin.unsafe(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${appRole}`);
    await applyVerificaBoundary(database.connectionString, appRole);
    creaPassword = randomUUID();
    await ensureCreaTaskRole(database.connectionString, creaPassword);
    const appUrl = new URL(database.connectionString);
    appUrl.username = appRole;
    appUrl.password = appPassword;
    app = postgres(appUrl.toString(), { max: 1, onnotice: () => {} });
    crea = postgres(creaTaskConnectionString(database.connectionString, creaPassword), { max: 1, onnotice: () => {} });
  }, 60_000);
  afterAll(async () => {
    await Promise.all([admin?.end(), app?.end(), crea?.end()]);
    await database?.cleanup();
  });

  // Il task con Verifica nasce dalla connessione crea-task: il canonico lo scrive il trigger di nascita nella stessa transazione.
  async function nuovoTask() {
    const { companyId, agentId } = await seedCompany(admin);
    const issueId = await seedIssue(crea, companyId, agentId, "in_progress", DESC);
    return { companyId, agentId, issueId };
  }

  it("il ruolo dell'app riceve permission denied su INSERT e UPDATE della Verifica e non diventa crea-task", async () => {
    const { companyId, agentId, issueId } = await nuovoTask();
    const senza = await seedIssue(app, companyId, agentId, "todo", "senza sezione");
    for (const origine of ["crea-task", "creazione", "modifica-approvata"]) {
      await expect(app`INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine, scritta_per_agente_id)
        VALUES (${senza}, ${companyId}, ${VERIFICA}, ${origine}, ${agentId})`)
        .rejects.toMatchObject({ code: "42501" });
    }
    await expect(app`UPDATE verifica.issue_verifiche SET testo = ${NUOVA} WHERE issue_id = ${issueId}`)
      .rejects.toMatchObject({ code: "42501" });
    await expect(app`UPDATE verifica.revisioni SET dopo = 'x' WHERE issue_id = ${issueId}`).rejects.toMatchObject({ code: "42501" });
    await expect(app.unsafe("SET ROLE paperclip_crea_task")).rejects.toMatchObject({ code: "42501" });
    expect((await app`SELECT testo FROM verifica.issue_verifiche WHERE issue_id = ${issueId}`)[0]?.testo).toBe(VERIFICA);
  });

  it("la Verifica nasce con il task, nella sua transazione; crea-task non la scrive senza approvazione", async () => {
    const { companyId, agentId, issueId } = await nuovoTask();
    const [riga] = await crea`SELECT testo, origine, scritta_da_db, versione, scritta_per_agente_id FROM verifica.issue_verifiche
      WHERE issue_id = ${issueId}`;
    expect(riga).toEqual({ testo: VERIFICA, origine: "creazione", scritta_da_db: "paperclip_crea_task", versione: 1, scritta_per_agente_id: agentId });
    const nascita = await app`SELECT campo, txid, db_session_user FROM verifica.revisioni WHERE issue_id = ${issueId} AND operazione = 'INSERT' ORDER BY id`;
    expect(nascita.map((r) => r.campo)).toEqual(["descrizione", "verifica"]);
    expect(nascita.map((r) => r.db_session_user)).toEqual(["paperclip_crea_task", "paperclip_crea_task"]);
    expect(nascita[0]!.txid).toBe(nascita[1]!.txid);
    // prima scrittura su un task esistente senza canonico: crea-task da solo non può, il superuser nemmeno con «creazione»
    const senza = await seedIssue(app, companyId, agentId, "todo", "senza sezione");
    await expect(crea`INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine, scritta_per_agente_id)
      VALUES (${senza}, ${companyId}, ${VERIFICA}, 'crea-task', ${agentId})`).rejects.toMatchObject({ code: "42501" });
    await expect(admin`INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine)
      VALUES (${senza}, ${companyId}, ${VERIFICA}, 'creazione')`).rejects.toMatchObject({ code: "42501" });
    await expect(crea`UPDATE verifica.issue_verifiche SET testo = ${NUOVA} WHERE issue_id = ${issueId}`)
      .rejects.toMatchObject({ code: "42501" });
    const [pendente] = await app`INSERT INTO approvals (company_id, type, requested_by_agent_id, status, payload)
      VALUES (${companyId}, 'verification_change', ${agentId}, 'pending', ${app.json({ proposta: NUOVA })}) RETURNING id`;
    await app`INSERT INTO issue_approvals (company_id, issue_id, approval_id) VALUES (${companyId}, ${issueId}, ${pendente!.id})`;
    await expect(crea`UPDATE verifica.issue_verifiche SET testo = ${NUOVA}, origine = 'modifica-approvata',
      approvazione_id = ${pendente!.id}, motivo = 'motivo scritto lungo abbastanza' WHERE issue_id = ${issueId}`)
      .rejects.toMatchObject({ code: "42501" });
    await expect(crea`DELETE FROM verifica.issue_verifiche WHERE issue_id = ${issueId}`).rejects.toMatchObject({ code: "42501" });
  });

  it("l'app non inserisce un task con Verifica (aggirerebbe crea-task); senza Verifica sì", async () => {
    const { companyId, agentId } = await seedCompany(admin);
    for (const status of ["todo", "done"]) {
      await expect(seedIssue(app, companyId, agentId, status, DESC)).rejects.toMatchObject({ code: "42501" });
    }
    expect(await admin`SELECT 1 FROM issues WHERE company_id = ${companyId}`).toHaveLength(0);
    const senza = await seedIssue(app, companyId, agentId, "todo", "senza sezione");
    expect(await admin`SELECT 1 FROM verifica.issue_verifiche WHERE issue_id = ${senza}`).toHaveLength(0);
  });

  it("crea-task non legge credenziali: account e verification negati, anche se concessi da un provisioning vecchio", async () => {
    // Simula il GRANT per nome del commit 55548df7: il nuovo provisioning deve toglierlo prima dei GRANT espliciti.
    await admin.unsafe(`GRANT SELECT ON public.account, public.verification TO ${CREA_TASK_ROLE}`);
    await ensureCreaTaskRole(database.connectionString, creaPassword);
    await expect(crea`SELECT password, access_token, refresh_token, id_token FROM public.account`)
      .rejects.toMatchObject({ code: "42501" });
    await expect(crea`SELECT value FROM public.verification`).rejects.toMatchObject({ code: "42501" });
    const leggibili = await admin<{ t: string }[]>`
      SELECT c.relname AS t FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v')
        AND has_table_privilege(${CREA_TASK_ROLE}, c.oid, 'SELECT')`;
    expect(leggibili.map((r) => r.t).sort()).toEqual([...CREA_TASK_SELECT_TABLES, ...BASE_LETTURA].sort());
    for (const t of ["account", "verification", "session", "user"]) {
      expect(CREA_TASK_SELECT_TABLES).not.toContain(t);
    }
    // e la creazione di un task con Verifica resta possibile
    const { issueId } = await nuovoTask();
    expect(await admin`SELECT 1 FROM verifica.issue_verifiche WHERE issue_id = ${issueId}`).toHaveLength(1);
  });

  it("0336, irrigidisci.sql e CREA_TASK_GRANTS concedono la lettura sulle stesse tabelle", () => {
    const elenco = (sql: string) => {
      const m = sql.match(/GRANT SELECT(?:, \w+)* ON ((?:public\.\w+,?\s*)+)TO paperclip_crea_task/g) ?? [];
      return new Set(m.flatMap((g) => [...g.matchAll(/public\.(\w+)/g)].map((x) => x[1])));
    };
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const migr = elenco(readFileSync(path.join(dir, "migrations/0336_verifica_canonica_storico.sql"), "utf8"));
    const irr = elenco(readFileSync(path.join(dir, "../verifica/irrigidisci.sql"), "utf8"));
    const attese = new Set([...CREA_TASK_SELECT_TABLES, ...BASE_LETTURA]);
    expect([...migr].sort()).toEqual([...attese].sort());
    expect([...irr].sort()).toEqual([...attese].sort());
    for (const s of [readFileSync(path.join(dir, "migrations/0336_verifica_canonica_storico.sql"), "utf8"),
      readFileSync(path.join(dir, "../verifica/irrigidisci.sql"), "utf8")]) {
      expect(s).not.toMatch(/relname\s*!~/);
      expect(s).toMatch(/REVOKE ALL ON ALL TABLES IN SCHEMA public FROM paperclip_crea_task/);
    }
  });

  it("crea-task non scrive fuori dalla sua superficie: niente DELETE di task, niente UPDATE di colonne non sue", async () => {
    const { issueId } = await nuovoTask();
    await expect(crea`DELETE FROM issues WHERE id = ${issueId}`).rejects.toMatchObject({ code: "42501" });
    await expect(crea`UPDATE issues SET status = 'done' WHERE id = ${issueId}`).rejects.toMatchObject({ code: "42501" });
    await expect(crea`UPDATE agents SET name = 'x'`).rejects.toMatchObject({ code: "42501" });
  });

  it("una sezione «## Verifica» vuota alla nascita non diventa canonica", async () => {
    const { companyId, agentId } = await nuovoTask();
    for (const descrizione of ["Fai.\n\n## Verifica\n\n## Note\nniente", "Fai.\n\n## Verifica\n   \n"]) {
      const id = await seedIssue(app, companyId, agentId, "todo", descrizione);
      expect(await crea`SELECT 1 FROM verifica.issue_verifiche WHERE issue_id = ${id}`).toHaveLength(0);
    }
  });

  it("decisione approvata, canonico, descrizione e storico nella stessa transazione di crea-task", async () => {
    const { companyId, agentId, issueId } = await nuovoTask();
    const [richiesta] = await app`INSERT INTO approvals (company_id, type, requested_by_agent_id, status, payload)
      VALUES (${companyId}, 'verification_change', ${agentId}, 'pending', ${app.json({ proposta: NUOVA })}) RETURNING id`;
    const approvalId = richiesta!.id as string;
    await app`INSERT INTO issue_approvals (company_id, issue_id, approval_id) VALUES (${companyId}, ${issueId}, ${approvalId})`;
    const motivo = "la versione pubblicata è la 1.2.4, non la 1.2.3";
    await crea.begin(async (tx) => {
      await tx`UPDATE approvals SET status = 'approved', decided_at = now(), updated_at = now() WHERE id = ${approvalId} AND status = 'pending'`;
      await tx`UPDATE verifica.issue_verifiche SET testo = ${NUOVA}, origine = 'modifica-approvata', approvazione_id = ${approvalId},
        motivo = ${motivo}, richiesta_da_agente_id = ${agentId}, richiesta_da_utente_id = NULL WHERE issue_id = ${issueId}`;
      await tx`UPDATE issues SET description = ${DESC.replace(VERIFICA, NUOVA)}, updated_at = now() WHERE id = ${issueId}`;
    });
    const storico = await app`SELECT campo, operazione, prima, dopo, db_session_user, richiedente_agente_id, motivo, approvazione_id,
      versione, txid, registrata_il FROM verifica.revisioni WHERE issue_id = ${issueId} AND operazione = 'UPDATE' ORDER BY id`;
    const verifica = storico.find((r) => r.campo === "verifica")!;
    const descrizione = storico.find((r) => r.campo === "descrizione")!;
    expect(verifica).toMatchObject({
      prima: VERIFICA, dopo: NUOVA, db_session_user: "paperclip_crea_task", richiedente_agente_id: agentId,
      motivo, approvazione_id: approvalId, versione: 2,
    });
    expect(verifica.registrata_il).toBeInstanceOf(Date);
    expect(descrizione).toMatchObject({ prima: DESC, dopo: DESC.replace(VERIFICA, NUOVA), db_session_user: "paperclip_crea_task" });
    expect(descrizione.txid).toBe(verifica.txid);
    // la stessa approvazione non vale due volte
    await expect(crea`UPDATE verifica.issue_verifiche SET testo = ${VERIFICA}, approvazione_id = ${approvalId}
      WHERE issue_id = ${issueId}`).rejects.toMatchObject({ code: "42501" });
  });

  it("se la transazione fallisce non resta niente: né decisione né canonico né storico", async () => {
    const { companyId, agentId, issueId } = await nuovoTask();
    const [richiesta] = await app`INSERT INTO approvals (company_id, type, requested_by_agent_id, status, payload)
      VALUES (${companyId}, 'verification_change', ${agentId}, 'pending', ${app.json({ proposta: "- un'altra proposta diversa dal testo" })}) RETURNING id`;
    await app`INSERT INTO issue_approvals (company_id, issue_id, approval_id) VALUES (${companyId}, ${issueId}, ${richiesta!.id})`;
    await expect(crea.begin(async (tx) => {
      await tx`UPDATE approvals SET status = 'approved' WHERE id = ${richiesta!.id}`;
      await tx`UPDATE verifica.issue_verifiche SET testo = ${NUOVA}, origine = 'modifica-approvata', approvazione_id = ${richiesta!.id},
        motivo = 'proposta diversa dal testo scritto' WHERE issue_id = ${issueId}`;
    })).rejects.toMatchObject({ code: "42501" });
    expect((await app`SELECT status FROM approvals WHERE id = ${richiesta!.id}`)[0]?.status).toBe("pending");
    expect((await app`SELECT testo, versione FROM verifica.issue_verifiche WHERE issue_id = ${issueId}`)[0]).toEqual({ testo: VERIFICA, versione: 1 });
    expect(await app`SELECT 1 FROM verifica.revisioni WHERE issue_id = ${issueId} AND operazione = 'UPDATE'`).toHaveLength(0);
  });

  it("se il task fallisce dopo l'INSERT non resta niente: né canonico né storico (AGE-6934)", async () => {
    const { companyId, agentId } = await seedCompany(admin);
    const id = randomUUID();
    // come syncIssueLabels con un'etichetta inesistente: errore dopo l'INSERT del task, rollback di tutto
    await expect(crea.begin(async (tx) => {
      await tx`INSERT INTO issues (id, company_id, title, status, description, created_by_agent_id)
        VALUES (${id}, ${companyId}, 'Task fallito', 'todo', ${DESC}, ${agentId})`;
      expect((await tx`SELECT testo FROM verifica.issue_verifiche WHERE issue_id = ${id}`)[0]?.testo).toBe(VERIFICA);
      await tx`INSERT INTO issue_labels (company_id, issue_id, label_id) VALUES (${companyId}, ${id}, ${randomUUID()})`;
    })).rejects.toMatchObject({ code: "23503" });
    expect(await admin`SELECT 1 FROM issues WHERE id = ${id}`).toHaveLength(0);
    expect(await admin`SELECT 1 FROM verifica.issue_verifiche WHERE issue_id = ${id}`).toHaveLength(0);
    expect(await admin`SELECT 1 FROM verifica.revisioni WHERE issue_id = ${id}`).toHaveLength(0);
  });

  it("un INSERT di più task (importazione) scrive il canonico di aperti e chiusi", async () => {
    const { companyId, agentId } = await seedCompany(admin);
    const [aperto, chiuso, senza] = [randomUUID(), randomUUID(), randomUUID()];
    const chiusa = DESC.replace("1.2.3", "7.7.7");
    await crea`INSERT INTO issues (id, company_id, title, status, description, created_by_agent_id) VALUES
      (${aperto}, ${companyId}, 'Aperto', 'todo', ${DESC}, ${agentId}),
      (${chiuso}, ${companyId}, 'Chiuso', 'done', ${chiusa}, ${agentId}),
      (${senza}, ${companyId}, 'Senza', 'done', 'niente sezione', ${agentId})`;
    const righe = await app`SELECT issue_id, testo, origine FROM verifica.issue_verifiche WHERE issue_id IN ${app([aperto, chiuso, senza])}`;
    expect(new Map(righe.map((r) => [r.issue_id, r.testo]))).toEqual(new Map([[aperto, VERIFICA], [chiuso, VERIFICA.replace("1.2.3", "7.7.7")]]));
    expect(righe.every((r) => r.origine === "creazione")).toBe(true);
  });
});

// AGE-6934 (KO QA 28/12): irrigidisci.sql concede a crea-task l'INSERT su issues (strada B) e il gate
// verifica.stato_confine() deve accettarlo. Si esegue lo script vero, come psql, poi il gate con i ruoli reali.
async function eseguiIrrigidisci(admin: postgres.Sql, appRole: string) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const testo = readFileSync(path.join(dir, "../verifica/irrigidisci.sql"), "utf8")
    .split("\n")
    .filter((riga) => !/^\\(set|if|else|endif)\b/.test(riga))
    .join("\n")
    .replaceAll(":'app_role'", `'${appRole}'`)
    .replaceAll(":'declassa_app'", "'0'");
  // \gexec: si esegue la query e poi ogni valore restituito, come fa psql
  const pezzi = testo.split(/^(.*)\\gexec\s*$/m);
  for (let i = 0; i < pezzi.length; i++) {
    if (i % 2 === 0) {
      if (pezzi[i].trim()) await admin.unsafe(pezzi[i]);
    } else {
      for (const riga of await admin.unsafe(pezzi[i])) await admin.unsafe(String(Object.values(riga)[0]));
    }
  }
}

describePostgres("irrigidisci.sql e verifica.stato_confine() con i ruoli reali", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let admin: postgres.Sql;
  let app: postgres.Sql;
  let crea: postgres.Sql;
  const appRole = "paperclip_app_gate";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-verifica-gate-");
    admin = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    const appPassword = randomUUID();
    await admin.unsafe(`CREATE ROLE ${appRole} LOGIN NOSUPERUSER PASSWORD '${scramSha256Verifier(appPassword)}'`);
    await admin.unsafe(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${appRole}`);
    await admin.unsafe(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${appRole}`);
    await eseguiIrrigidisci(admin, appRole);
    // password-crea-task.sh: solo un verifier SCRAM, mai la password in chiaro
    const creaPassword = randomUUID();
    await admin.unsafe(`ALTER ROLE ${CREA_TASK_ROLE} PASSWORD '${scramSha256Verifier(creaPassword)}'`);
    const appUrl = new URL(database.connectionString);
    appUrl.username = appRole;
    appUrl.password = appPassword;
    app = postgres(appUrl.toString(), { max: 1, onnotice: () => {} });
    crea = postgres(creaTaskConnectionString(database.connectionString, creaPassword), { max: 1, onnotice: () => {} });
  }, 60_000);
  afterAll(async () => {
    await Promise.all([admin?.end(), app?.end(), crea?.end()]);
    await database?.cleanup();
  });

  const gate = () => app<{ controllo: string; ok: boolean; dettaglio: string }[]>`SELECT controllo, ok, dettaglio FROM verifica.stato_confine(session_user)`;

  it("dopo irrigidisci.sql ogni controllo del gate è vero, letto dall'app come fa connettiCreaTaskEsterno()", async () => {
    const righe = await gate();
    expect(righe.filter((r) => !r.ok)).toEqual([]);
    expect(righe.map((r) => r.controllo)).toEqual(expect.arrayContaining([
      "crea-task può far nascere un task con la sua Verifica (strada B, AGE-6934)",
      "crea-task senza altri permessi di scrittura",
      "crea-task solo con i permessi dell'elenco (AGE-6934)",
    ]));
  });

  it("con i soli GRANT di irrigidisci.sql crea-task fa nascere un task con la Verifica", async () => {
    const { companyId, agentId } = await seedCompany(admin);
    const id = await seedIssue(crea, companyId, agentId, "todo", DESC);
    const [riga] = await app`SELECT testo, scritta_da_db FROM verifica.issue_verifiche WHERE issue_id = ${id}`;
    expect(riga).toMatchObject({ testo: VERIFICA, scritta_da_db: CREA_TASK_ROLE });
  });

  it("il gate resta falso per un permesso estraneo concesso a crea-task", async () => {
    const casi: [string, string, string][] = [
      ["GRANT SELECT ON public.account TO paperclip_crea_task", "crea-task solo con i permessi dell'elenco (AGE-6934)", "account:SELECT"],
      ["GRANT UPDATE (status) ON public.issues TO paperclip_crea_task", "crea-task senza altri permessi di scrittura", ""],
      ["GRANT DELETE ON public.issues TO paperclip_crea_task", "crea-task solo con i permessi dell'elenco (AGE-6934)", "issues:DELETE"],
      ["GRANT INSERT ON public.approvals TO paperclip_crea_task", "crea-task solo con i permessi dell'elenco (AGE-6934)", "approvals:INSERT"],
    ];
    for (const [grant, controllo, dettaglio] of casi) {
      await admin.unsafe(grant);
      try {
        const riga = (await gate()).find((r) => r.controllo === controllo);
        expect(riga?.ok, grant).toBe(false);
        if (dettaglio) expect(riga?.dettaglio).toContain(dettaglio);
      } finally {
        await admin.unsafe(grant.replace(/^GRANT/, "REVOKE").replace(/ TO /, " FROM "));
      }
    }
    expect((await gate()).filter((r) => !r.ok)).toEqual([]);
  });
});
