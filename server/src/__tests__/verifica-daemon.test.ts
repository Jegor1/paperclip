import { describe, expect, it } from "vitest";
import {
  createAgentsMeIdentify, createBoardSessionIdentify, createDaemonWriter, ORPHAN_ROWS_PER_HOUR, VerificaDaemonError, type DaemonStore, type JournalEntry,
} from "../services/verifica-daemon.js";
import { VERIFICATION_APPROVAL_TYPE } from "../services/issue-verification.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CAROL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ISSUE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ISSUE2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const APPR = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const APPR2 = "99999999-9999-4999-8999-999999999999";
const USER = "user-alice";
const TOKENS: Record<string, { agentId: string; companyId: string }> = {
  "tok-alice": { agentId: ALICE, companyId: COMPANY }, "tok-bob": { agentId: BOB, companyId: COMPANY },
};

function fake() {
  const rows = new Map<string, { companyId: string; testo: string; attoreId: string | null; utenteId: string | null; approvazioneId: string | null; at: number }>();
  const issues = new Map<string, { companyId: string; createdByAgentId: string | null; createdByUserId?: string | null }>();
  const approvals = new Map<string, any>();
  const consumed = new Set<string>();
  const links = new Set<string>();
  const agents = new Map<string, any>([
    [ALICE, { companyId: COMPANY, adapterType: "claude_local", adapterConfig: { model: "claude-opus-4" } }],
    [BOB, { companyId: COMPANY, adapterType: "codex_local", adapterConfig: { model: "gpt-5" } }],
    [CAROL, { companyId: COMPANY, adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-4" } }],
  ]);
  let clock = 1_000_000_000;
  const store: DaemonStore = {
    async findRow(id) { const r = rows.get(id); return r ? { ...r } : null; },
    async findIssue(id) { const i = issues.get(id); return i ? { ...i, createdByUserId: i.createdByUserId ?? null } : null; },
    async countOrphansByActor(identity, since) {
      return [...rows.entries()].filter(([id, r]) => ("agentId" in identity
        ? r.attoreId === identity.agentId : r.utenteId === identity.userId) && r.at > since && !issues.has(id)).length;
    },
    async insertRow(i) {
      if (rows.has(i.issueId)) return false;
      rows.set(i.issueId, { companyId: i.companyId, testo: i.testo,
        attoreId: "agentId" in i.identity ? i.identity.agentId : null,
        utenteId: "userId" in i.identity ? i.identity.userId : null,
        approvazioneId: null, at: clock }); return true;
    },
    async findApproval(id) { return approvals.get(id) ?? null; },
    async approvalLinkedToIssue(a, i) { return links.has(`${a}:${i}`); },
    async findAgent(id) { return agents.get(id) ?? null; },
    async updateRow(i) {
      const r = rows.get(i.issueId);
      if (!r || r.companyId !== i.companyId) return "used";
      if (r.approvazioneId === i.approvalId) return r.testo === i.testo ? "already_applied" : "used";
      if (consumed.has(i.approvalId)) return "used";
      consumed.add(i.approvalId);
      await Promise.resolve();
      r.testo = i.testo; r.approvazioneId = i.approvalId; return "updated";
    },
  };
  const journal: JournalEntry[] = [];
  const writer = createDaemonWriter({
    store, journal: (e) => journal.push(e), now: () => clock,
    identify: async (t) => { if (t === "boom") throw new Error("rete"); return TOKENS[t] ?? null; },
    identifyUser: async (cookie) => cookie === "session-alice" ? { userId: USER, companyId: COMPANY } : null,
  });
  function approve(id: string, over: Record<string, unknown> = {}, issueId = ISSUE, proposta = "- nuova condizione") {
    approvals.set(id, {
      companyId: COMPANY, type: VERIFICATION_APPROVAL_TYPE, status: "approved", requestedByAgentId: ALICE, decidedByUserId: null,
      payload: { issueId, proposta, decisione: { esito: "approvata", approvatore: { agentId: BOB, board: false } } }, ...over,
    });
    links.add(`${id}:${issueId}`);
  }
  return { rows, issues, approvals, links, journal, writer, approve, tick: (ms: number) => { clock += ms; } };
}

const ins = (token: string | null, extra: Record<string, unknown> = {}) =>
  ({ issueId: ISSUE, companyId: COMPANY, testo: "- cosa verificare", actorToken: token, ...extra });
const code = async (p: Promise<unknown>) => p.then(() => null, (e) => (e instanceof VerificaDaemonError ? `${e.status}:${e.code}` : `altro:${e}`));

describe("demone crea-task: /v1/insert", () => {
  it("scrive con l'attore validato e registra l'attore, mai quello del corpo", async () => {
    const t = fake();
    expect(await t.writer.insert(ins("tok-alice", { agentId: BOB, userId: "mallory" }))).toBe("scritta");
    expect(t.rows.get(ISSUE)?.attoreId).toBe(ALICE);
    expect(t.journal.at(-1)).toEqual({ attore: ALICE, operazione: "insert", issueId: ISSUE, esito: "scritta" });
  });

  it("PROVA 1: insert su un task altrui è rifiutato", async () => {
    const t = fake();
    t.issues.set(ISSUE, { companyId: COMPANY, createdByAgentId: BOB });
    expect(await code(t.writer.insert(ins("tok-alice")))).toBe("403:non_creatore");
    expect(t.rows.size).toBe(0);
    t.issues.set(ISSUE, { companyId: COMPANY, createdByAgentId: ALICE });
    expect(await t.writer.insert(ins("tok-alice"))).toBe("scritta");
  });

  it("PROVA 2: token inventato, assente o con identità non verificabile: nessuna scrittura (fail closed)", async () => {
    const t = fake();
    expect(await code(t.writer.insert(ins("inventato")))).toBe("401:token_non_valido");
    expect(await code(t.writer.insert(ins(null)))).toBe("401:token_assente");
    expect(await code(t.writer.insert(ins("boom")))).toBe("503:identita_non_verificabile");
    expect(t.rows.size).toBe(0);
    expect(JSON.stringify(t.journal)).not.toMatch(/inventato|boom|tok-/);
  });

  it("rifiuta una company diversa da quella dell'attore", async () => {
    const t = fake();
    expect(await code(t.writer.insert(ins("tok-alice", { companyId: "22222222-2222-4222-8222-222222222222" })))).toBe("403:altra_company");
  });

  it("valida la sessione dell'utente e conserva il creatore verificato", async () => {
    const t = fake();
    expect(await t.writer.insert(ins(null, { actorCookie: "session-alice", userId: "falso" }))).toBe("scritta");
    expect(t.rows.get(ISSUE)?.utenteId).toBe(USER);
    expect(t.journal.at(-1)?.attore).toBe(`user:${USER}`);
    expect(await t.writer.insert(ins(null, { actorCookie: "session-alice" }))).toBe("uguale");
    t.issues.set(ISSUE2, { companyId: COMPANY, createdByAgentId: null, createdByUserId: "altro" });
    expect(await code(t.writer.insert(ins(null, { issueId: ISSUE2, actorCookie: "session-alice" })))).toBe("403:non_creatore");
    expect(await code(t.writer.insert(ins(null, { issueId: ISSUE2, actorCookie: "falsa" })))).toBe("401:token_non_valido");
  });

  it("riga già presente: stesso attore e testo = uguale; altro attore o testo = diversa (409)", async () => {
    const t = fake();
    await t.writer.insert(ins("tok-alice"));
    expect(await t.writer.insert(ins("tok-alice"))).toBe("uguale");
    expect(await t.writer.insert(ins("tok-alice", { testo: "- altro" }))).toBe("diversa");
  });

  it("riga scritta da un attore, poi un altro attore sul task futuro: diversa", async () => {
    const t = fake();
    await t.writer.insert(ins("tok-alice"));
    expect(await t.writer.insert(ins("tok-bob"))).toBe("diversa");
  });

  it("tetto di righe senza task per attore, che scende quando il task nasce", async () => {
    const t = fake();
    for (let i = 0; i < ORPHAN_ROWS_PER_HOUR; i += 1) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      expect(await t.writer.insert(ins("tok-alice", { issueId: id }))).toBe("scritta");
    }
    expect(await code(t.writer.insert(ins("tok-alice", { issueId: ISSUE2 })))).toBe("429:troppe_righe_senza_task");
    expect(await t.writer.insert(ins("tok-bob", { issueId: ISSUE2 }))).toBe("scritta");
    t.issues.set("00000000-0000-4000-8000-000000000000", { companyId: COMPANY, createdByAgentId: ALICE });
    expect(await t.writer.insert(ins("tok-alice", { issueId: "77777777-7777-4777-8777-777777777777" }))).toBe("scritta");
  });
});

describe("demone crea-task: /v1/update-approved", () => {
  const upd = (over: Record<string, unknown> = {}) => ({ issueId: ISSUE, testo: "- nuova condizione", approvalId: APPR, ...over });
  async function seeded() { const t = fake(); await t.writer.insert(ins("tok-alice")); return t; }

  it("applica il testo dell'approvazione, non quello del corpo", async () => {
    const t = await seeded(); t.approve(APPR);
    await t.writer.updateApproved(upd({ testo: "- TESTO DELL'ATTACCANTE" }));
    expect(t.rows.get(ISSUE)).toMatchObject({ testo: "- nuova condizione", approvazioneId: APPR });
    expect(t.journal.at(-1)).toEqual({ attore: BOB, operazione: "update-approved", issueId: ISSUE, esito: "aggiornata" });
  });

  it("PROVA 3: update-approved con testo diverso da quello approvato non lo applica", async () => {
    const t = await seeded(); t.approve(APPR, {}, ISSUE, "- approvato");
    await t.writer.updateApproved(upd({ testo: "- altro" }));
    expect(t.rows.get(ISSUE)?.testo).toBe("- approvato");
  });

  it("PROVA 4: un'approvazione già usata non si riusa su un altro task", async () => {
    const t = await seeded();
    t.approve(APPR);
    await t.writer.updateApproved(upd());
    await t.writer.insert(ins("tok-alice", { issueId: ISSUE2 }));
    t.links.add(`${APPR}:${ISSUE2}`);
    (t.approvals.get(APPR).payload as any).issueId = ISSUE2;
    expect(await code(t.writer.updateApproved(upd({ issueId: ISSUE2 })))).toBe("409:approvazione_gia_usata");
    expect(t.rows.get(ISSUE2)?.testo).toBe("- cosa verificare");
  });

  it("la stessa approvazione sulla stessa riga è idempotente (ritentativo del server)", async () => {
    const t = await seeded(); t.approve(APPR);
    await t.writer.updateApproved(upd());
    await t.writer.updateApproved(upd());
    expect(t.rows.get(ISSUE)?.testo).toBe("- nuova condizione");
  });

  it("rifiuta il replay A → B → A anche sullo stesso task", async () => {
    const t = await seeded();
    t.approve(APPR, {}, ISSUE, "- testo A");
    t.approve(APPR2, {}, ISSUE, "- testo B");
    await t.writer.updateApproved(upd());
    await t.writer.updateApproved(upd({ approvalId: APPR2 }));
    expect(await code(t.writer.updateApproved(upd()))).toBe("409:approvazione_gia_usata");
    expect(t.rows.get(ISSUE)?.testo).toBe("- testo B");
  });

  it("due richieste concorrenti con la stessa approvazione la consumano una sola volta", async () => {
    const t = await seeded(); t.approve(APPR);
    const results = await Promise.allSettled([t.writer.updateApproved(upd()), t.writer.updateApproved(upd())]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(t.rows.get(ISSUE)?.testo).toBe("- nuova condizione");
  });

  it("rifiuta: non approvata, di un altro task, non collegata, stesso richiedente, stesso vendor, approvazione inesistente", async () => {
    const t = await seeded();
    t.approve(APPR, { status: "pending" });
    expect(await code(t.writer.updateApproved(upd()))).toBe("403:approvazione_non_approvata");
    t.approve(APPR, {}, ISSUE2);
    expect(await code(t.writer.updateApproved(upd()))).toBe("403:approvazione_di_un_altro_task");
    t.approve(APPR); t.links.delete(`${APPR}:${ISSUE}`);
    expect(await code(t.writer.updateApproved(upd()))).toBe("403:approvazione_di_un_altro_task");
    t.approve(APPR, { requestedByAgentId: BOB });
    expect(await code(t.writer.updateApproved(upd()))).toBe("403:approvatore_uguale_al_richiedente");
    t.approve(APPR);
    t.approvals.get(APPR).payload.decisione.approvatore.agentId = CAROL;
    expect(await code(t.writer.updateApproved(upd()))).toBe("403:stesso_vendor");
    expect(await code(t.writer.updateApproved(upd({ approvalId: APPR2 })))).toBe("404:approvazione_assente");
    expect(t.rows.get(ISSUE)?.approvazioneId).toBe(null);
  });

  it("Jegor (board) approva senza vincolo di vendor, letto dal DB e non dal corpo", async () => {
    const t = await seeded();
    t.approve(APPR, { decidedByUserId: "jegor" });
    t.approvals.get(APPR).payload.decisione.approvatore = { agentId: null, board: true };
    await t.writer.updateApproved(upd());
    expect(t.journal.at(-1)?.attore).toBe("board:jegor");
    // il payload dice board ma la riga non ha un decisore umano: rifiutata
    t.approve(APPR2, { decidedByUserId: null });
    t.approvals.get(APPR2).payload.decisione.approvatore = { agentId: null, board: true };
    expect(await code(t.writer.updateApproved(upd({ approvalId: APPR2 })))).toBe("403:approvatore_non_valido");
  });
});

describe("identità: GET /api/agents/me", () => {
  const okFetch = (status: number, body: unknown = {}) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  it("accetta solo 200 con id e companyId; 401 = non valido; 5xx e rete = errore", async () => {
    expect(await createAgentsMeIdentify("http://x", 100, okFetch(200, { id: ALICE, companyId: COMPANY }))("t")).toEqual({ agentId: ALICE, companyId: COMPANY });
    expect(await createAgentsMeIdentify("http://x", 100, okFetch(200, { id: "x" }))("t")).toBeNull();
    expect(await createAgentsMeIdentify("http://x", 100, okFetch(401))("t")).toBeNull();
    await expect(createAgentsMeIdentify("http://x", 100, okFetch(500))("t")).rejects.toThrow();
    await expect(createAgentsMeIdentify("http://x", 100, (async () => { throw new Error("rete"); }) as unknown as typeof fetch)("t")).rejects.toThrow();
  });
});

describe("identità utente: sessione board e company", () => {
  it("accetta solo una sessione autenticata con accesso alla company", async () => {
    const fetchImpl = (async (url: string) => new Response(JSON.stringify(url.endsWith("get-session")
      ? { session: { id: `paperclip:session:${USER}`, userId: USER } } : { id: COMPANY }), { status: 200 })) as typeof fetch;
    expect(await createBoardSessionIdentify("http://x", 100, fetchImpl)("cookie", COMPANY)).toEqual({ userId: USER, companyId: COMPANY });
    const localTrusted = (async () => new Response(JSON.stringify({ session: { id: `paperclip:local_trusted:${USER}`, userId: USER } }), { status: 200 })) as typeof fetch;
    expect(await createBoardSessionIdentify("http://x", 100, localTrusted)("cookie", COMPANY)).toBeNull();
    const denied = (async (url: string) => new Response(url.endsWith("get-session")
      ? JSON.stringify({ session: { id: `paperclip:session:${USER}`, userId: USER } }) : "{}",
    { status: url.endsWith("get-session") ? 200 : 403 })) as typeof fetch;
    expect(await createBoardSessionIdentify("http://x", 100, denied)("cookie", COMPANY)).toBeNull();
  });
});
