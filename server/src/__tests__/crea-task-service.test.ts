import { describe, expect, it } from "vitest";
import { createCreaTaskHandler, createHttpVerificaWriter, startCreaTaskServer, type CreaTaskStore, type StoreApproval } from "../services/crea-task-service.js";

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ISSUE = U(1), COMPANY = U(2), APPROVAL = U(3), AGENT = U(4);
const ATTUALE = "- versione 0.4.8 risponde su macOS e Windows";
const PROPOSTA = "- versione 0.4.9 risponde su macOS e Windows";
const NOW = new Date("2026-12-27T12:00:00Z");

function payload(over: Record<string, any> = {}) {
  return {
    issueId: ISSUE, attuale: ATTUALE, proposta: PROPOSTA,
    richiedente: { agentId: U(9), vendor: ["anthropic"] },
    decisione: { esito: "approvata", approvatore: { agentId: AGENT, userId: null, vendor: ["openai"], board: false } },
    ...over,
  };
}

function fakeStore(opts: { issue?: { companyId: string; createdAt: Date; description: string | null } | null; verifica?: string | null; approval?: Partial<StoreApproval> | null; linked?: boolean } = {}) {
  const calls: string[] = [];
  let verifica = opts.verifica === undefined ? null : opts.verifica;
  const store: CreaTaskStore = {
    async issue() { return opts.issue === undefined ? null : opts.issue; },
    async verifica() { return verifica === null ? null : { testo: verifica, companyId: COMPANY }; },
    async approval() { return opts.approval === null ? null : { id: APPROVAL, companyId: COMPANY, type: "verification_change", status: "approved", payload: payload(), ...opts.approval }; },
    async approvalLinkedToIssue() { return opts.linked ?? true; },
    async insert(i) { calls.push("insert"); if (verifica !== null) return false; verifica = i.testo; return true; },
    async update(i) { calls.push("update"); verifica = i.testo; return true; },
  };
  return { store, calls, current: () => verifica };
}

const upd = { issueId: ISSUE, testo: PROPOSTA, approvalId: APPROVAL };

describe("servizio crea-task: modifica approvata", () => {
  it("scrive con una richiesta approvata da un agente di vendor diverso", async () => {
    const f = fakeStore({ verifica: ATTUALE });
    const r = await createCreaTaskHandler(f.store, () => NOW)("POST", "/verifica/update-approved", upd);
    expect(r.status).toBe(200);
    expect(f.current()).toBe(PROPOSTA);
  });

  it("scrive con una richiesta approvata dalla board", async () => {
    const f = fakeStore({ verifica: ATTUALE, approval: { payload: payload({ decisione: { esito: "approvata", approvatore: { board: true, userId: "u1" } } }) } });
    expect((await createCreaTaskHandler(f.store)("POST", "/verifica/update-approved", upd)).status).toBe(200);
  });

  it("scrive una richiesta di una persona approvata da un agente", async () => {
    const f = fakeStore({ verifica: ATTUALE, approval: { payload: payload({ richiedente: { userId: "u1" } }) } });
    expect((await createCreaTaskHandler(f.store)("POST", "/verifica/update-approved", upd)).status).toBe(200);
  });

  const rifiuti: Array<[string, Parameters<typeof fakeStore>[0], Record<string, any>?]> = [
    ["richiesta inesistente", { verifica: ATTUALE, approval: null }],
    ["richiesta ancora in attesa", { verifica: ATTUALE, approval: { status: "pending" } }],
    ["richiesta respinta", { verifica: ATTUALE, approval: { status: "rejected" } }],
    ["tipo di approvazione sbagliato", { verifica: ATTUALE, approval: { type: "hire_agent" } }],
    ["azienda diversa", { verifica: ATTUALE, approval: { companyId: U(77) } }],
    ["richiesta di un altro task", { verifica: ATTUALE, approval: { payload: payload({ issueId: U(55) }) } }],
    ["richiesta non collegata al task", { verifica: ATTUALE, linked: false }],
    ["testo diverso da quello approvato", { verifica: ATTUALE }, { testo: "- un'altra Verifica più comoda per me" }],
    ["richiesta già applicata (non parte dall'attuale)", { verifica: PROPOSTA }],
    ["approvata dallo stesso vendor del richiedente", { verifica: ATTUALE, approval: { payload: payload({ decisione: { esito: "approvata", approvatore: { agentId: AGENT, vendor: ["anthropic"], board: false } } }) } }],
    ["approvata dal richiedente stesso", { verifica: ATTUALE, approval: { payload: payload({ decisione: { esito: "approvata", approvatore: { agentId: U(9), vendor: ["openai"], board: false } } }) } }],
    ["senza decisione registrata", { verifica: ATTUALE, approval: { payload: payload({ decisione: undefined }) } }],
    ["decisione non approvata dentro una richiesta approved", { verifica: ATTUALE, approval: { payload: payload({ decisione: { esito: "respinta", approvatore: { board: true } } }) } }],
  ];
  for (const [nome, opts, body] of rifiuti) {
    it(`rifiuta: ${nome}`, async () => {
      const f = fakeStore(opts);
      const r = await createCreaTaskHandler(f.store)("POST", "/verifica/update-approved", { ...upd, ...body });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(f.calls).not.toContain("update");
    });
  }

  it("rifiuta senza approvalId e con id non validi", async () => {
    const f = fakeStore({ verifica: ATTUALE });
    const h = createCreaTaskHandler(f.store);
    expect((await h("POST", "/verifica/update-approved", { issueId: ISSUE, testo: PROPOSTA })).status).toBe(400);
    expect((await h("POST", "/verifica/update-approved", { ...upd, issueId: "x'; drop" })).status).toBe(400);
    expect(f.calls).toEqual([]);
  });
});

describe("servizio crea-task: prima scrittura", () => {
  const ins = { issueId: ISSUE, companyId: COMPANY, testo: ATTUALE };

  it("scrive per un task appena creato e confermato nel database", async () => {
    const f = fakeStore({ issue: { companyId: COMPANY, createdAt: NOW, description: `## Verifica\n${ATTUALE}` } });
    const r = await createCreaTaskHandler(f.store, () => NOW)("POST", "/verifica/insert", ins);
    expect(r).toEqual({ status: 200, body: { esito: "scritta" } });
  });

  it("rifiuta la prima scrittura locale per un task inesistente senza lasciare una Verifica", async () => {
    const f = fakeStore();
    const r = await createCreaTaskHandler(f.store, () => NOW)("POST", "/verifica/insert", ins);
    expect(r).toMatchObject({ status: 403, body: { code: "task_inesistente" } });
    expect(f.current()).toBeNull();
    expect(f.calls).toEqual([]);
  });

  it("riusa la riga con lo stesso testo e dice «diversa» con un altro, senza toccarla", async () => {
    const f = fakeStore({ verifica: ATTUALE });
    const h = createCreaTaskHandler(f.store);
    expect((await h("POST", "/verifica/insert", ins)).body).toEqual({ esito: "uguale" });
    expect((await h("POST", "/verifica/insert", { ...ins, testo: PROPOSTA })).body).toEqual({ esito: "diversa" });
    expect(f.calls).toEqual([]);
  });

  it("un agente che chiama a mano non mette una Verifica a un task che esiste da tempo", async () => {
    const f = fakeStore({ issue: { companyId: COMPANY, createdAt: new Date(NOW.getTime() - 3_600_000), description: null } });
    const r = await createCreaTaskHandler(f.store, () => NOW)("POST", "/verifica/insert", ins);
    expect(r.status).toBe(403);
    expect(f.calls).toEqual([]);
  });

  it("un task vecchio senza riga accetta la prima Verifica solo con una richiesta approvata valida", async () => {
    const vecchio = { companyId: COMPANY, createdAt: new Date(NOW.getTime() - 3_600_000), description: null };
    const buona = fakeStore({ issue: vecchio, approval: { payload: payload({ proposta: ATTUALE }) } });
    expect((await createCreaTaskHandler(buona.store, () => NOW)("POST", "/verifica/insert", { ...ins, approvalId: APPROVAL })).status).toBe(200);
    const cattiva = fakeStore({ issue: vecchio, approval: { status: "pending" } });
    expect((await createCreaTaskHandler(cattiva.store, () => NOW)("POST", "/verifica/insert", { ...ins, approvalId: APPROVAL })).status).toBe(403);
    expect(cattiva.calls).toEqual([]);
  });

  it("rifiuta un task di un'altra azienda", async () => {
    const f = fakeStore({ issue: { companyId: U(88), createdAt: NOW, description: `## Verifica\n${ATTUALE}` } });
    expect((await createCreaTaskHandler(f.store, () => NOW)("POST", "/verifica/insert", ins)).status).toBe(403);
  });

  it("per un task appena creato accetta solo la Verifica già registrata nella descrizione", async () => {
    const recente = { companyId: COMPANY, createdAt: NOW, description: `## Verifica\n${ATTUALE}` };
    const buona = fakeStore({ issue: recente });
    expect((await createCreaTaskHandler(buona.store, () => NOW)("POST", "/verifica/insert", ins)).status).toBe(200);
    const cattiva = fakeStore({ issue: recente });
    expect((await createCreaTaskHandler(cattiva.store, () => NOW)("POST", "/verifica/insert", { ...ins, testo: PROPOSTA })).status).toBe(403);
    expect(cattiva.calls).toEqual([]);
    const senza = fakeStore({ issue: { ...recente, description: null } });
    expect((await createCreaTaskHandler(senza.store, () => NOW)("POST", "/verifica/insert", ins)).status).toBe(403);
    expect(senza.calls).toEqual([]);
  });
});

describe("servizio crea-task: HTTP", () => {
  it("rifiuta il POST locale senza task e non inserisce alcuna riga", async () => {
    const f = fakeStore();
    const server = await startCreaTaskServer(createCreaTaskHandler(f.store, () => NOW), 0);
    const port = (server.address() as { port: number }).port;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/verifica/insert`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ issueId: ISSUE, companyId: COMPANY, testo: ATTUALE }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "task_inesistente" });
      expect(f.current()).toBeNull();
      expect(f.calls).toEqual([]);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("il client del server e il servizio parlano, e il rifiuto arriva come errore", async () => {
    const f = fakeStore({ verifica: ATTUALE, approval: { status: "pending" } });
    const server = await startCreaTaskServer(createCreaTaskHandler(f.store), 0);
    const port = (server.address() as { port: number }).port;
    try {
      const writer = createHttpVerificaWriter(`http://127.0.0.1:${port}`);
      expect(await writer.insert({ issueId: ISSUE, companyId: COMPANY, testo: ATTUALE })).toBe("uguale");
      await expect(writer.updateApproved(upd)).rejects.toThrow(/403/);
      expect(f.calls).toEqual([]);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("il client rifiuta un indirizzo non locale e il servizio non ascolta fuori da loopback", async () => {
    expect(() => createHttpVerificaWriter("http://10.0.0.5:3199")).toThrow();
    expect(() => startCreaTaskServer(createCreaTaskHandler(fakeStore().store), 0, "0.0.0.0")).toThrow();
  });
});
