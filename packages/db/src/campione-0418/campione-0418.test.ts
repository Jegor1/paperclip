// AGE-7539: prova del tool campione 0418 con fixture sintetiche su Postgres embedded.
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ensurePostgresDatabase, inspectMigrations } from "../client.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../test-embedded-postgres.js";
import { Anonimizzatore } from "./anonimizza.js";
import { CasoNonReperibile, costruisciCampione, selezionaCasi, type Campione, type Limiti } from "./campione.js";
import { cartellaNelPolmone, main } from "./cli.js";
import { contaVerifica, importaCampione, MIGRAZIONE_DI_PARTENZA } from "./importa.js";
import { conSorgenteInSolaLettura } from "./sorgente.js";
import { leggiVerifica } from "./verifica.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbedded = support.supported ? describe : describe.skip;

// Testi "personali" riconoscibili: non devono mai comparire in file o log.
const NOME = "Mariangela Pellegrinotti";
const EMAIL = "mariangela.pellegrinotti@esempio.it";
const descr = (corpo: string) => `Richiesta di ${NOME} (${EMAIL}).\n\n${corpo}`;

const CASI_FIXTURE = {
  1: descr("Contesto.\n\n## Verifica\n- PROVA 1: il test passa per Pellegrinotti"),
  2: descr("## Verifica\n- prima\n\n## Verifica\n- seconda"),
  3: descr("## Verifica\n\n## Note\naltro"),
  4: descr("Esempio:\n```md\n## Verifica\n- dentro il codice\n```\nfine"),
  5: descr("Nessuna sezione qui."),
  6: descr("## Verifica\n- chiuso ma con verifica"),
  7: descr("## Verifica\n- dopo le modifiche di Pellegrinotti"),
} as const;
// Caso 4 «misto»: «## Verifica» nel codice ma anche una sezione reale. Non prova l'esclusione del codice.
const MISTO_4 = descr("```md\n## Verifica\n- nel codice\n```\n\n## Verifica\n- sezione reale");

describe("anonimizzazione", () => {
  it("preserva struttura, intestazioni Verifica e lunghezza; toglie i testi", () => {
    const a = new Anonimizzatore();
    for (const testo of Object.values(CASI_FIXTURE)) {
      const out = a.testo(testo);
      expect(out).toHaveLength(testo.length);
      expect(out).not.toContain("Pellegrinotti");
      expect(out).not.toContain("esempio");
      expect(leggiVerifica(out).sezioni).toBe(leggiVerifica(testo).sezioni);
      expect(leggiVerifica(out).intestazioniInCodice).toBe(leggiVerifica(testo).intestazioniInCodice);
      expect(leggiVerifica(out).testo?.length ?? null).toBe(leggiVerifica(testo).testo?.length ?? null);
      expect(out.replace(/[\p{L}\p{N}]/gu, "x")).toBe(testo.replace(/[\p{L}\p{N}]/gu, "x"));
    }
  });

  it("ID stabili nella stessa esecuzione, diversi tra esecuzioni, e dettagli con chiavi invariate", () => {
    const id = randomUUID();
    const a = new Anonimizzatore();
    const b = new Anonimizzatore();
    expect(a.id(id)).toBe(a.id(id));
    expect(a.id(id)).not.toBe(id);
    expect(a.id(id)).not.toBe(b.id(id));
    const d = a.dettagli({ _previous: { description: CASI_FIXTURE[7], status: "todo", assigneeUserId: "user-xyz" }, identifier: "AGE-12", ref: id }) as Record<string, Record<string, unknown>>;
    expect(Object.keys(d._previous!)).toEqual(["description", "status", "assigneeUserId"]);
    expect(d._previous!.status).toBe("todo");
    expect(String(d._previous!.description)).not.toContain(NOME.split(" ")[0]);
    expect(d._previous!.assigneeUserId).toMatch(/^anon-/);
    expect(JSON.stringify(d)).not.toContain(id);
    expect(JSON.stringify(d)).not.toContain("AGE-12");
  });

  it("nei dettagli resta in chiaro solo un elenco chiuso di codici", () => {
    const a = new Anonimizzatore();
    const d = a.dettagli({
      unblockDescriptor: { action: "Mariangela", kind: "Pellegrinotti" },
      reason: "Pellegrinotti",
      status: "todo",
      priority: "high",
      action: "issue.updated",
      source: "valore-libero",
    }) as { unblockDescriptor: { action: string; kind: string }; reason: string; status: string; priority: string; action: string; source: string };
    const json = JSON.stringify(d);
    expect(json).not.toContain("Mariangela");
    expect(json).not.toContain("Pellegrinotti");
    expect(json).not.toContain("valore-libero");
    expect(d.unblockDescriptor.action).toHaveLength("Mariangela".length);
    expect(d.reason).toHaveLength("Pellegrinotti".length);
    expect(d.status).toBe("todo");
    expect(d.priority).toBe("high");
    expect(d.action).toBe("issue.updated");
  });

  it("cartella di uscita solo nel polmone", () => {
    expect(() => cartellaNelPolmone("/tmp/fuori", "/home/agenzia/polmone")).toThrow();
    expect(() => cartellaNelPolmone("/home/agenzia/polmone/../x", "/home/agenzia/polmone")).toThrow();
    expect(cartellaNelPolmone("/home/agenzia/polmone/c", "/home/agenzia/polmone")).toBe("/home/agenzia/polmone/c");
  });
});

describeEmbedded("campione 0418 su Postgres embedded", () => {
  let db: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let sql: ReturnType<typeof postgres>;
  const company = randomUUID();
  const companyParziale = randomUUID();
  const agente = randomUUID();
  const utente = "utente-reale-42";
  const ids: Record<number, string> = {};
  let misto4 = "";
  const originali: string[] = [];
  const limiti: Limiti = { pagina: 5, maxIssue: 60, maxAttivitaPerPagina: 200, maxStoricoPerIssue: 50 };

  async function issue(companyId: string, description: string, status: string, creata: Date): Promise<string> {
    const id = randomUUID();
    originali.push(id);
    await sql`insert into issues (id, company_id, title, description, status, created_by_agent_id, created_by_user_id, created_at, updated_at)
      values (${id}, ${companyId}, ${`Titolo per ${NOME}`}, ${description}, ${status}, ${agente}, ${utente}, ${creata}, ${creata})`;
    return id;
  }
  async function attivita(issueId: string, action: string, details: unknown, il: Date) {
    const id = randomUUID();
    originali.push(id);
    await sql`insert into activity_log (id, company_id, actor_type, actor_id, action, entity_type, entity_id, agent_id, details, created_at)
      values (${id}, ${company}, 'agent', ${agente}, ${action}, 'issue', ${issueId}, ${agente}, ${sql.json(details as never)}, ${il})`;
  }

  beforeAll(async () => {
    db = await startEmbeddedPostgresTestDatabase("paperclip-campione-0418-");
    sql = postgres(db.connectionString, { max: 1, onnotice: () => {} });
    originali.push(company, agente, utente);
    await sql`insert into companies (id, name, issue_prefix) values (${company}, ${`Azienda di ${NOME}`}, 'ZZZ'), (${companyParziale}, 'Altra', 'YYY')`;
    await sql`insert into agents (id, company_id, name) values (${agente}, ${company}, ${`Agente di ${NOME}`})`;
    const t0 = Date.UTC(2026, 10, 1);
    let k = 0;
    const quando = () => new Date(t0 + (k += 1) * 60_000);
    // Il caso raro (codice) è il più vecchio: la selezione deve arrivarci a pagine.
    ids[4] = await issue(company, CASI_FIXTURE[4], "todo", quando());
    // Il misto è più recente del caso 4 puro: la selezione lo incontra prima e deve scartarlo.
    misto4 = await issue(company, MISTO_4, "todo", quando());
    for (const caso of [1, 2, 3, 5, 6, 7] as const) {
      ids[caso] = await issue(company, CASI_FIXTURE[caso], caso === 6 ? "done" : "in_progress", quando());
    }
    // Riempitivi recenti: aperti senza Verifica (non devono rubare i casi rari).
    for (let i = 0; i < 20; i += 1) await issue(company, descr(`riempitivo ${i}`), "todo", quando());
    // Storico: tre modifiche della descrizione sul caso 7, una creazione sul caso 1, rumore sul caso 6.
    const creato7 = (await sql<{ c: Date }[]>`select created_at as c from issues where id = ${ids[7]}`)[0]!.c;
    await attivita(ids[7]!, "issue.created", { title: `di ${NOME}` }, creato7);
    for (let i = 1; i <= 3; i += 1) {
      await attivita(ids[7]!, "issue.updated", { description: CASI_FIXTURE[7], _previous: { description: `versione ${i} di ${NOME}` } }, new Date(creato7.getTime() + i * 1000));
    }
    await attivita(ids[1]!, "issue.updated", { status: "in_progress", unblockDescriptor: { action: "Mariangela" }, reason: "Pellegrinotti", _previous: { status: "todo" } }, new Date(t0 + 999_000));
    await attivita(ids[6]!, "issue.updated", { status: "done", _previous: { status: "in_progress" } }, new Date(t0 + 999_000));
    // Altra azienda: solo un caso, per la diagnosi.
    await sql`insert into issues (company_id, title, description, status) values (${companyParziale}, 'x', ${CASI_FIXTURE[5]}, 'todo')`;
  }, 180_000);

  afterAll(async () => {
    await sql?.end({ timeout: 1 });
    await db?.cleanup();
  });

  it("seleziona i sette casi a pagine, entro i limiti dichiarati", async () => {
    const sel = await conSorgenteInSolaLettura(db.connectionString, (tx) => selezionaCasi(tx, company, limiti));
    // Il caso 5 lo soddisfano anche i riempitivi (più recenti): basta che sia aperto e senza Verifica.
    const { 5: _cinque, ...rari } = ids;
    const scelti = Object.fromEntries([...sel.scelti].map(([n, c]) => [n, c.id]));
    expect(scelti).toMatchObject(rari);
    expect(sel.scelti.get(5)!.lettura).toMatchObject({ sezioni: 0, intestazioniInCodice: 0 });
    expect(Object.values(scelti)).not.toContain(misto4);
    expect(sel.scelti.get(4)!.lettura).toMatchObject({ sezioni: 0 });
    expect(sel.scelti.size).toBe(7);
    expect(sel.issueLette).toBeLessThanOrEqual(limiti.maxIssue);
    expect(sel.pagine).toBeGreaterThan(1);
    expect(sel.scelti.get(1)!.modifiche).toBe(0);
    expect(sel.scelti.get(7)!.modifiche).toBe(3);
  });

  it("si ferma con diagnosi se un caso non è reperibile entro i limiti", async () => {
    const corto: Limiti = { ...limiti, maxIssue: 10 };
    const errore = await conSorgenteInSolaLettura(db.connectionString, (tx) => costruisciCampione(tx, company, corto)).catch((e) => e);
    expect(errore).toBeInstanceOf(CasoNonReperibile);
    expect((errore as CasoNonReperibile).diagnosi.casiMancanti).toContain(4);
    expect((errore as CasoNonReperibile).diagnosi.issueLette).toBeLessThanOrEqual(10);
    const parziale = await conSorgenteInSolaLettura(db.connectionString, (tx) => costruisciCampione(tx, companyParziale, limiti)).catch((e) => e);
    expect((parziale as CasoNonReperibile).diagnosi.casiMancanti).toEqual([1, 2, 3, 4, 6, 7]);
  });

  it("la connessione sorgente è in sola lettura", async () => {
    const tentativo = conSorgenteInSolaLettura(db.connectionString, async (tx) => {
      await tx.execute(`insert into companies (name) values ('non deve entrare')` as never);
    });
    const errore = await tentativo.catch((e) => e) as { cause?: { code?: string } };
    expect(errore.cause?.code).toBe("25006");
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from companies where name = 'non deve entrare'`;
    expect(n).toBe(0);
  });

  it("esporta storico completo e solo dati anonimizzati; importa su DB fermo a 0333 e la 0418 dà le attese", async () => {
    const polmone = await mkdtemp(join(tmpdir(), "polmone-campione-"));
    const prima = await sql<{ n: number }[]>`select (select count(*) from issues)::int + (select count(*) from activity_log)::int as n`;
    const log: string[] = [];
    const spie = [vi.spyOn(console, "log"), vi.spyOn(console, "error")];
    for (const s of spie) s.mockImplementation((...a: unknown[]) => { log.push(a.map(String).join(" ")); });
    process.env.CAMPIONE_SORGENTE_DATABASE_URL = db.connectionString;
    process.env.CAMPIONE_POLMONE = polmone;
    try {
      const codice = await main(["esporta", "--company", company, "--out", join(polmone, "out"), "--pagina", "5", "--max-issue", "60", "--max-storico", "50"]);
      expect(codice, log.join("\n")).toBe(0);
    } finally {
      for (const s of spie) s.mockRestore();
      delete process.env.CAMPIONE_SORGENTE_DATABASE_URL;
      delete process.env.CAMPIONE_POLMONE;
    }
    const dopo = await sql<{ n: number }[]>`select (select count(*) from issues)::int + (select count(*) from activity_log)::int as n`;
    expect(dopo[0]!.n).toBe(prima[0]!.n);

    const [file] = await readdir(join(polmone, "out"));
    const grezzo = await readFile(join(polmone, "out", file!), "utf8");
    const testoLog = log.join("\n");
    for (const vietato of [...originali, company, NOME.split(" ")[0]!, NOME.split(" ")[1]!, EMAIL, "esempio", db.connectionString, "paperclip:"]) {
      expect(grezzo).not.toContain(vietato);
      expect(testoLog).not.toContain(vietato);
    }
    const campione = JSON.parse(grezzo) as Campione;
    expect(campione.casi.map((c) => c.caso)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(campione.tabelle.issues).toHaveLength(7);
    expect(Object.keys(campione.tabelle)).toEqual(["companies", "agents", "issues", "activity_log"]);
    const s7 = campione.completezza_storico[6]!;
    expect(s7).toMatchObject({ righe_esportate: 4, righe_nel_sorgente: 4, modifiche_descrizione: 3 });
    const aggiornamenti7 = campione.tabelle.activity_log.filter((a) => a.entity_id === campione.casi[6]!.issue_id && a.action === "issue.updated");
    expect(aggiornamenti7).toHaveLength(3);
    for (const a of aggiornamenti7) expect((a.details as { _previous: { description: string } })._previous.description).toMatch(/^\w+ \d \w+ \w+ \w+$/);
    expect(campione.attese_0418).toEqual({
      issue_verifiche: 4, revisioni: 10,
      da_ricontrollare: { descrizione_modificata_dopo_creazione: 1, piu_sezioni_verifica: 1, verifica_vuota: 1 },
    });

    // Import in un database nuovo dello stesso cluster di prova, fermo a 0333, poi 0334+ (0335 = 0418 della PR #36).
    const admin = db.connectionString.replace(/\/paperclip$/, "/postgres");
    await ensurePostgresDatabase(admin, "campione_0418");
    const destinazione = db.connectionString.replace(/\/paperclip$/, "/campione_0418");
    const esito = await importaCampione(destinazione, campione, { applicaSuccessive: true });
    expect(esito.ultima_iniziale).toBe(MIGRAZIONE_DI_PARTENZA);
    expect(esito.migrazioni_successive![0]).toMatch(/^0334_/);
    expect(esito.migrazioni_successive!.some((m) => /_issue_verifica_separata\.sql$/.test(m))).toBe(true);
    expect(esito.conteggi_dopo).toEqual(campione.attese_0418);
    expect(esito.coerente).toBe(true);
    expect((await inspectMigrations(destinazione)).status).toBe("upToDate");
    expect(await contaVerifica(destinazione)).toEqual(campione.attese_0418);
    // AGE-7772: prove sintetiche puntuali della migrazione 0418/0335 per i casi
    // assenti nel DB operativo della company default. Non sono prove operative.
    const sqlDest = postgres(destinazione, { max: 1, onnotice: () => {} });
    try {
      const caso = (n: number) => campione.casi.find((c) => c.caso === n)!.issue_id;
      const descrizione = (n: number) => String(campione.tabelle.issues.find((i) => i.id === caso(n))!.description);
      const verifica2 = await sqlDest<{ testo: string }[]>`select testo from verifica.issue_verifiche where issue_id = ${caso(2)}`;
      expect(verifica2).toHaveLength(1);
      expect(verifica2[0]!.testo).toBe(leggiVerifica(descrizione(2)).testo);
      expect(await sqlDest`select motivo from verifica.da_ricontrollare where issue_id = ${caso(2)} and motivo = 'piu_sezioni_verifica'`).toHaveLength(1);

      const verifica3 = await sqlDest<{ testo: string }[]>`select testo from verifica.issue_verifiche where issue_id = ${caso(3)}`;
      expect(verifica3).toEqual([{ testo: "" }]);
      expect(await sqlDest`select motivo from verifica.da_ricontrollare where issue_id = ${caso(3)} and motivo = 'verifica_vuota'`).toHaveLength(1);

      expect(await sqlDest`select issue_id from verifica.issue_verifiche where issue_id = ${caso(4)}`).toHaveLength(0);
      expect(await sqlDest`select motivo from verifica.da_ricontrollare where issue_id = ${caso(4)}`).toHaveLength(0);
    } finally {
      await sqlDest.end({ timeout: 1 });
    }
    // Il DB non vuoto viene rifiutato: niente import su database già in uso.
    await expect(importaCampione(destinazione, campione, { applicaSuccessive: false })).rejects.toThrow(/vuoto/);
    await rm(polmone, { recursive: true, force: true });
  }, 240_000);
});
