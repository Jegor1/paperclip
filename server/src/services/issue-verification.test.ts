import { describe, expect, it } from "vitest";
import {
  assertClosingProofs,
  missingClosingProofs,
  assertVerificaBeforeWork,
  verificaDaScrivereNota,
  assertVerificaOnCreate,
  assertVerificaOnUpdate,
  evaluateVerificaPatch,
  parseVerifica,
  replaceVerificaSection,
  validateVerificaText,
  vendorsOfAgent,
  vendorsOverlap,
  verificaHash,
  withApprovedVerificaChange,
} from "./issue-verification.js";

const OK = "## Verifica\n\n- versione.php risponde 0.4.8 per macOS e Windows\n- il test X passa e fallisce sul codice di prima\n";
const DESC = `Fai la cosa.\n\n${OK}\n## Note\nniente`;

describe("parseVerifica", () => {
  it("legge la sezione fino al titolo successivo", () => {
    const p = parseVerifica(DESC);
    expect(p.count).toBe(1);
    expect(p.text).toContain("versione.php");
    expect(p.text).not.toContain("niente");
  });
  it("ignora l'intestazione dentro un blocco di codice", () => {
    expect(parseVerifica("```\n## Verifica\n- a\n```\n").count).toBe(0);
  });
  it("conta le sezioni doppie", () => {
    expect(parseVerifica(`${OK}\n## Verifica\n- altra cosa lunga abbastanza qui\n`).count).toBe(2);
  });
  it("normalizza fine riga e spazi", () => {
    expect(parseVerifica(OK.replace(/\n/g, "\r\n")).text).toBe(parseVerifica(OK).text);
    expect(verificaHash("- a  \n- b")).toBe(verificaHash("- a\n- b"));
  });
  it("sostituisce solo il corpo della sezione", () => {
    const out = replaceVerificaSection(DESC, "- nuova condizione molto precisa qui");
    expect(out).toContain("Fai la cosa.");
    expect(out).toContain("## Note");
    expect(parseVerifica(out).text).toBe("- nuova condizione molto precisa qui");
  });
});

describe("validateVerificaText", () => {
  it("accetta condizioni controllabili", () => expect(validateVerificaText(parseVerifica(OK).text)).toBeNull());
  it("rifiuta vuoto, segnaposto e frasi corte", () => {
    expect(validateVerificaText("")).not.toBeNull();
    expect(validateVerificaText("- TODO")).not.toBeNull();
    expect(validateVerificaText("- funziona")).not.toBeNull();
    expect(validateVerificaText("testo senza elenco ma lungo abbastanza da sembrare vero")).not.toBeNull();
  });
});

describe("creazione", () => {
  it("rifiuta un task creato da un agente senza verifica", () => {
    expect(() => assertVerificaOnCreate({ createdByAgentId: "a", description: "solo testo" })).toThrow(/manca la verifica/);
    expect(() => assertVerificaOnCreate({ createdByAgentId: "a", description: null })).toThrow(/manca la verifica/);
  });
  it("accetta con verifica", () => {
    expect(() => assertVerificaOnCreate({ createdByAgentId: "a", description: DESC })).not.toThrow();
  });
  it("non respinge Jegor, le routine e i task di sistema", () => {
    expect(() => assertVerificaOnCreate({ createdByAgentId: null, description: "solo testo" })).not.toThrow();
    expect(() => assertVerificaOnCreate({ createdByAgentId: "a", description: "x", originKind: "task_watchdog" })).not.toThrow();
  });
  it("rifiuta verifica doppia o segnaposto", () => {
    expect(() => assertVerificaOnCreate({ createdByAgentId: "a", description: "## Verifica\n- TODO\n" })).toThrow(/non valida/);
    expect(() => assertVerificaOnCreate({ createdByAgentId: "a", description: `${OK}\n${OK}` })).toThrow(/più sezioni/);
  });
});

describe("modifica", () => {
  const existing = { id: "i1", description: DESC, status: "in_progress", createdAt: new Date(), originKind: "manual" };
  it("lascia passare modifiche che non toccano la verifica", () => {
    expect(() => assertVerificaOnUpdate(existing, { description: DESC.replace("Fai la cosa.", "Fai un'altra cosa.") })).not.toThrow();
    expect(() => assertVerificaOnUpdate(existing, { status: "in_review" })).not.toThrow();
  });
  it("rifiuta di cambiare, allargare, restringere o togliere la verifica", () => {
    expect(() => assertVerificaOnUpdate(existing, { description: DESC.replace("0.4.8", "0.4.9") })).toThrow(/immutabile/);
    expect(() => assertVerificaOnUpdate(existing, { description: DESC.replace(/- il test X.*\n/, "") })).toThrow(/immutabile/);
    expect(() => assertVerificaOnUpdate(existing, { description: DESC + "\n## Verifica\n- altro lungo abbastanza qui ok" })).toThrow(/immutabile/);
    expect(() => assertVerificaOnUpdate(existing, { description: "Fai la cosa." })).toThrow(/immutabile/);
    expect(() => assertVerificaOnUpdate(existing, { description: null })).toThrow(/immutabile/);
    expect(() => assertVerificaOnUpdate(existing, { description: DESC.replace("## Verifica", "## Verifica (v2)") })).toThrow(/immutabile/);
  });
  it("accetta il cambio solo se è quello approvato", async () => {
    const changed = replaceVerificaSection(DESC, "- nuova condizione molto precisa qui");
    expect(() => assertVerificaOnUpdate(existing, { description: changed })).toThrow(/immutabile/);
    await withApprovedVerificaChange("i1", "- nuova condizione molto precisa qui", async () => {
      expect(() => assertVerificaOnUpdate(existing, { description: changed })).not.toThrow();
      expect(() => assertVerificaOnUpdate(existing, { description: DESC.replace("0.4.8", "0.4.9") })).toThrow(/immutabile/);
    });
    expect(() => assertVerificaOnUpdate(existing, { description: changed })).toThrow(/immutabile/);
  });
  it("done senza verifica passa solo per task anteriori al 25/11", () => {
    const old = { id: "i2", description: "senza", status: "in_progress", createdAt: new Date("2026-01-01"), originKind: "manual" };
    expect(() => assertVerificaOnUpdate(old, { status: "done" })).not.toThrow();
    expect(() => assertVerificaOnUpdate({ ...old, createdAt: new Date("2026-11-25T00:00:00.000Z") }, { status: "done" })).toThrow(/Chiusura rifiutata/);
    expect(() => assertVerificaOnUpdate(existing, { status: "done" })).not.toThrow();
    expect(() => assertVerificaOnUpdate({ ...old, originKind: "task_watchdog" }, { status: "done" })).not.toThrow();
  });
  it("la prima verifica di un task vecchio è ammessa senza approvazione, poi serve il cambio approvato", async () => {
    const old = { id: "i3", description: "senza", status: "todo", createdAt: new Date("2026-01-01"), originKind: "manual" };
    expect(evaluateVerificaPatch(old, old.description, { description: `senza\n\n${OK}` }).kind).toBe("first");
    expect(() => assertVerificaOnUpdate(old, { description: `senza\n\n${OK}` })).not.toThrow();
    expect(() => assertVerificaOnUpdate(old, { description: "senza\n\n## Verifica\n- TODO\n" })).toThrow(/non valida/);
    const written = { ...old, description: `senza\n\n${OK}` };
    const changed = replaceVerificaSection(written.description, "- nuova condizione controllabile nel file tests/x.py");
    expect(() => assertVerificaOnUpdate(written, { description: changed })).toThrow(/immutabile/);
    await withApprovedVerificaChange(old.id, "- nuova condizione controllabile nel file tests/x.py", async () => {
      expect(() => assertVerificaOnUpdate(written, { description: changed })).not.toThrow();
    });
    expect(() => assertVerificaOnUpdate(written, { description: changed })).toThrow(/immutabile/);
  });
});

describe("Verifica senza condizioni (AGE-6934)", () => {
  const fresh = { description: "Lavoro.\n\n## Verifica\n\n", status: "in_progress", originKind: "manual", createdAt: new Date("2099-01-01") };
  it("non basta per chiudere un task nuovo", () => {
    expect(() => assertVerificaOnUpdate(fresh, { status: "done" })).toThrow(/Chiusura rifiutata/);
    expect(() => assertClosingProofs(fresh, "PROVA 1: `curl versione.php` risponde 0.4.8 in docs/x.md")).toThrow(/task nuovo/);
  });
});

describe("task nuovi arrivati senza verifica", () => {
  it("non si lavorano finché non ce l'hanno; i vecchi sì", () => {
    const fresh = { description: "richiesta di Jegor", status: "todo", createdAt: new Date("2099-01-01"), originKind: "manual", identifier: "AGE-1" };
    expect(() => assertVerificaBeforeWork(fresh)).toThrow(/senza verifica/);
    expect(() => assertVerificaBeforeWork({ ...fresh, createdAt: new Date("2026-11-01") })).not.toThrow();
    expect(() => assertVerificaBeforeWork({ ...fresh, description: DESC })).not.toThrow();
  });
});

describe("istruzione all'agente su un task senza verifica (AGE-9967)", () => {
  const fresh = { description: "richiesta di Jegor", status: "todo", createdAt: new Date("2099-01-01"), originKind: "manual", identifier: "AGE-1" };
  it("c'è per un task nuovo e regolato senza verifica, e dice di scriverla per prima", () => {
    const nota = verificaDaScrivereNota(fresh);
    expect(nota).toMatch(/## Verifica/);
    expect(nota).toMatch(/per prima cosa/i);
    expect(nota).toContain("AGE-1");
  });
  it("sparisce appena la verifica c'è, e non c'è per task vecchi o non regolati", () => {
    expect(verificaDaScrivereNota({ ...fresh, description: DESC })).toBeNull();
    expect(verificaDaScrivereNota({ ...fresh, createdAt: new Date("2026-11-01") })).toBeNull();
    expect(verificaDaScrivereNota({ ...fresh, originKind: "task_watchdog" })).toBeNull();
  });
  it("un agente che porta il task in lavorazione scrivendo insieme la verifica passa", () => {
    expect(() => assertVerificaBeforeWork({ ...fresh, description: DESC })).not.toThrow();
  });
});

describe("vendor", () => {
  const claude = { adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5", env: { CLAUDE_CODE_EXECUTABLE: { type: "plain", value: "/x/claude-agenzia" } } } };
  const claudeLocale = { adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5", env: { CLAUDE_CODE_EXECUTABLE: { type: "plain", value: "/x/claude-locale" } } } };
  const codex = { adapterType: "codex_local", adapterConfig: { model: "gpt-6-sol" } };
  const hermes = { adapterType: "hermes_local", adapterConfig: { model: "xiaomi/mimo-v2.6-pro", provider: "openrouter" } };
  it("Claude = Anthropic, Codex = OpenAI, Hermes MiMo = Xiaomi, claude-locale = Alibaba con ripiego Anthropic", () => {
    expect(vendorsOfAgent(claude)).toEqual(["anthropic"]);
    expect(vendorsOfAgent(codex)).toEqual(["openai"]);
    expect(vendorsOfAgent(hermes)).toEqual(["xiaomi"]);
    expect(vendorsOfAgent(claudeLocale)).toEqual(["alibaba", "anthropic"]);
  });
  it("stesso vendor si sovrappone, vendor diversi no", () => {
    expect(vendorsOverlap(vendorsOfAgent(claude), vendorsOfAgent(claudeLocale))).toBe(true);
    expect(vendorsOverlap(vendorsOfAgent(claude), vendorsOfAgent(codex))).toBe(false);
    expect(vendorsOverlap(vendorsOfAgent(claudeLocale), vendorsOfAgent(codex))).toBe(false);
    expect(vendorsOverlap(vendorsOfAgent(codex), vendorsOfAgent(codex))).toBe(true);
  });
  it("il campo vendor della configurazione forza il valore", () => {
    expect(vendorsOfAgent({ adapterType: "claude_local", adapterConfig: { model: "claude-x", vendor: "Alibaba" } })).toEqual(["alibaba"]);
  });
});

describe("prove di chiusura (caso AGE-5161)", () => {
  const issue = { description: DESC, status: "in_progress", originKind: "manual" };
  const proofs = "PROVA 1: curl versione.php -> 0.4.8 macOS e Windows\nPROVA 2: pytest tests/x.py passa, fallisce su commit a1b2c3";
  it("chiusura senza commento o con commento generico è rifiutata", () => {
    expect(() => assertClosingProofs(issue, null)).toThrow(/prova di ogni condizione/);
    expect(() => assertClosingProofs(issue, "Fatto, tutto ok")).toThrow(/prove/);
    expect(() => assertClosingProofs(issue, "PROVA 1: curl versione.php -> 0.4.8 macOS e Windows")).toThrow(/2/);
    expect(() => assertClosingProofs(issue, "PROVA 1: ok\nPROVA 2: ok")).toThrow(/prove/);
  });
  it("con una prova per condizione passa", () => {
    expect(() => assertClosingProofs(issue, proofs)).not.toThrow();
  });
});

describe("chiusura storica senza sezione Verifica (AGE-6400)", () => {
  const old = { description: "Richiesta: sistemare il controllo e documentare l'esito.", status: "in_progress", originKind: "manual", createdAt: new Date("2026-11-24T23:59:59.999Z") };
  const good = "PROVA 1: `pnpm test issue-verification` passa con 12 test verdi in server/src/services/issue-verification.test.ts";
  it("accetta prove numerate, non vuote e verificabili ricavate dalla richiesta", () => {
    expect(() => assertClosingProofs(old, good)).not.toThrow();
    expect(() => assertClosingProofs(old, `${good}\nPROVA 2: docs/verifica-task.md riporta la regola e 2 esempi di chiusura`)).not.toThrow();
  });
  it("rifiuta prove assenti, vuote, negative, duplicate o con numeri mancanti", () => {
    expect(() => assertClosingProofs(old, null)).toThrow(/Mancano o sono vuote/);
    expect(() => assertClosingProofs(old, "PROVA 1: ")).toThrow(/Mancano o sono vuote/);
    expect(() => assertClosingProofs(old, "PROVA 1: `pnpm test` fallito con errore 500 in tests/x.py")).toThrow(/fallito/);
    expect(() => assertClosingProofs(old, `${good}\n${good}`)).toThrow(/stesso numero/);
    expect(() => assertClosingProofs(old, "PROVA 2: `pnpm test` passa con 12 test verdi in tests/x.py")).toThrow(/1/);
  });
  it("rifiuta comunque il task nato dal 25/11 senza Verifica", () => {
    expect(() => assertClosingProofs({ ...old, createdAt: new Date("2026-11-25T00:00:00.000Z") }, good)).toThrow(/task nuovo/);
  });
});

describe("prove di chiusura", () => {
  const issue = { description: DESC, originKind: "manual", status: "in_progress" };
  it("rifiuta la chiusura senza una prova per condizione (caso AGE-5161)", () => {
    expect(() => assertClosingProofs(issue, "Fatto, tutto ok")).toThrow(/prova di ogni condizione/);
    expect(() => assertClosingProofs(issue, "PROVA 1: curl versione.php dice 0.4.8 per mac e win")).toThrow(/2/);
    expect(() => assertClosingProofs(issue, null)).toThrow(/prove/);
  });
  it("accetta una prova per ogni condizione", () => {
    const ok = "PROVA 1: curl versione.php risponde 0.4.8 per macOS e Windows\nPROVA 2: pytest tests/x passa, su HEAD~1 fallisce (log in /lavori/AGE-1)";
    expect(() => assertClosingProofs(issue, ok)).not.toThrow();
  });
  it("rifiuta prove segnaposto o troppo corte", () => {
    expect(() => assertClosingProofs(issue, "PROVA 1: ok\nPROVA 2: fatto")).toThrow();
  });
});

describe("alternative nella Verifica (AGE-8925)", () => {
  const first = "- `store.py token` restituisce un token valido, con riga PROVA nel task (senza stampare i valori).";
  const second = "- Oppure commento motivato: nessuna strada senza Jegor, con cosa serve esattamente.";
  const mandatory = "- Il rapporto tests/chiusura.txt contiene il risultato del controllo obbligatorio.";
  const proof1 = "PROVA 1: `store.py token` restituisce token valido, valori non stampati nel log";
  const proof2 = "PROVA 2: commento in /lavori/AGE-5426/esito.txt spiega la strada senza Jegor";
  const issue = (items: string) => ({ description: `## Verifica\n${items}`, originKind: "manual", status: "in_progress" });

  it("chiude con la prima alternativa valida, senza PROVA 2", () => {
    expect(missingClosingProofs(`${first}\n${second}`, proof1)).toEqual([]);
    expect(() => assertClosingProofs(issue(`${first}\n${second}`), proof1)).not.toThrow();
  });
  it("accetta anche la seconda alternativa e un blocco introdotto da Oppure", () => {
    expect(() => assertClosingProofs(issue(`${first}\n${second}`), proof2)).not.toThrow();
    expect(() => assertClosingProofs(issue(`${first}\nOppure\n- commento in /lavori/AGE-5426/esito.txt che documenta la via alternativa`), proof1)).not.toThrow();
  });
  it("rifiuta la condizione congiuntiva obbligatoria senza PROVA 3", () => {
    expect(missingClosingProofs(`${first}\n${second}\n${mandatory}`, proof1)).toEqual([3]);
    expect(() => assertClosingProofs(issue(`${first}\n${second}\n${mandatory}`), proof1)).toThrow(/3/);
  });
  it("esige una prova valida nel gruppo, ma ignora l'alternativa non scelta", () => {
    const invalid = "PROVA 2: `store.py token` non passa per errore 500 nel controllo";
    expect(() => assertClosingProofs(issue(`${first}\n${second}`), `${proof1}\n${invalid}`)).not.toThrow();
    expect(() => assertClosingProofs(issue(`${first}\n${second}`), invalid)).toThrow(/PROVA 2/);
  });
});

// AGE-5208 A: chiusura vera, la prova deve essere verificabile e non ammettere un fallimento
import { badClosingProofs } from "./issue-verification.js";

describe("chiusura vera (AGE-5208)", () => {
  const issue = { description: DESC, originKind: "manual", status: "in_progress" };
  const ok2 = "PROVA 2: pytest tests/x passa, su HEAD~1 fallisce (log in /lavori/AGE-1)";
  const rifiuti: Array<[string, string]> = [
    ["non passato", "PROVA 1: il controllo di versione.php è non passato per macOS 0.4.8"],
    ["non passa", "PROVA 1: `curl versione.php` non passa su Windows 0.4.8"],
    ["fallito", "PROVA 1: `curl versione.php` fallito con errore 500 su macOS"],
    ["fallisce", "PROVA 1: `curl versione.php` fallisce con errore 500 su macOS"],
    ["N/A", "PROVA 1: N/A, `curl versione.php` non applicabile qui, 0.4.8"],
    ["n/a", "PROVA 1: `curl versione.php` n/a per macOS 0.4.8 e Windows"],
    ["non verificato", "PROVA 1: `curl versione.php` non verificato per macOS 0.4.8"],
    ["da verificare", "PROVA 1: da verificare, `curl versione.php` su macOS 0.4.8"],
    ["NON PASSATO maiuscolo", "PROVA 1: `curl versione.php` NON PASSATO su macOS 0.4.8"],
  ];
  for (const [nome, riga] of rifiuti) {
    it(`rifiuta «${nome}» con 422 e dice quale condizione`, () => {
      let err: any;
      try { assertClosingProofs(issue, `${riga}\n${ok2}`); } catch (e) { err = e; }
      expect(err, "doveva rifiutare").toBeTruthy();
      expect(err.status).toBe(422);
      expect(String(err.message)).toMatch(/PROVA 1/);
      expect(String(err.message)).toMatch(/non ammette|contiene|ammessa/i);
    });
  }
  it("rifiuta una prova senza elemento verificabile (niente comando, percorso, URL o numero)", () => {
    const riga = "PROVA 1: ho controllato la pagina della versione per macOS e Windows";
    expect(badClosingProofs(`${riga}\n${ok2}`)[0]).toMatchObject({ n: 1 });
    expect(() => assertClosingProofs(issue, `${riga}\n${ok2}`)).toThrow(/verificabile/);
  });
  it("accetta ognuno dei quattro elementi verificabili", () => {
    expect(badClosingProofs("PROVA 1: eseguito `bash prova.sh` e tutto torna regolare")).toEqual([]);
    expect(badClosingProofs("PROVA 1: il file è /home/agenzia/lavori/AGE-9/esito.txt ed è completo")).toEqual([]);
    expect(badClosingProofs("PROVA 1: la pagina https://esempio.it/versione risponde correttamente")).toEqual([]);
    expect(badClosingProofs("PROVA 1: la versione pubblicata per tutte le piattaforme è la 0.4.8")).toEqual([]);
  });
  it("«fallisce» sul codice di prima resta ammesso (prova che il test serve)", () => {
    expect(badClosingProofs("PROVA 1: pytest test_y passa; sul codice di prima fallisce (log /lavori/x)")).toEqual([]);
    expect(badClosingProofs("PROVA 1: pytest test_y passa; su HEAD~1 fallito (log AGE-1)")).toEqual([]);
  });
  it("«N/A» dentro un percorso non è un segnaposto", () => {
    expect(badClosingProofs("PROVA 1: letto /var/lib/n/a/esito.txt con tutte le righe")).toEqual([]);
  });
  it("una prova buona per ogni condizione passa ancora", () => {
    const buone = "PROVA 1: curl versione.php risponde 0.4.8 per macOS e Windows\n" + ok2;
    expect(() => assertClosingProofs(issue, buone)).not.toThrow();
  });
});

// AGE-5208 revisione: falsi rifiuti, forme negative, verificabile vero, doppioni, annullamento motivato
import { assertCancelReason, duplicateClosingProofs } from "./issue-verification.js";
import { readFileSync } from "node:fs";

describe("chiusura vera: revisione (AGE-5208)", () => {
  const issue = { description: DESC, originKind: "manual", status: "in_progress" };
  it("ammette la prova di un controllo che rifiuta (4xx, rifiutato, codice di prima)", () => {
    for (const riga of [
      "PROVA 1: il PATCH senza prove fallisce con 422 (`curl -X PATCH /api/issues/1`)",
      "PROVA 1: non passa: risposta 422 dal server su /api/issues/1",
      "PROVA 1: il test non passa sul codice di prima e passa con la patch (`pytest t.py`)",
      "PROVA 1: rifiutato con 422 e messaggio atteso, esito 200 dopo la correzione",
      "PROVA 1: `pytest t.py` fallisce senza la patch, 26/26 passano con la patch",
      "PROVA 1: su HEAD~1 il test è fallito (`pytest t.py`), ora 0 falliti",
    ]) expect(badClosingProofs(riga), riga).toEqual([]);
  });
  it("«sulla versione» non è una scusa", () => {
    expect(badClosingProofs("PROVA 1: `pytest t.py` fallisce sulla versione 0.4.8 di macOS")).toHaveLength(1);
  });
  it("copre le forme negative", () => {
    for (const frase of ["è fallita", "sono fallite", "non è passato", "non è passata", "non verificata", "non verificati",
      "non superato", "non superata", "non eseguito", "non eseguita", "saltato", "saltata", "KO", "ko", "failed", "n.a.", "n/a", "N/A", "❌"]) {
      expect(badClosingProofs(`PROVA 1: \`pytest t.py\` ${frase} su macOS 0.4.8`), frase).toHaveLength(1);
    }
  });
  it("«da verificare» è un esito solo a inizio prova o da solo", () => {
    expect(badClosingProofs("PROVA 1: da verificare (`pytest t.py` 26/26)")).toHaveLength(1);
    expect(badClosingProofs("PROVA 1: Da verificare")).toHaveLength(1);
    expect(badClosingProofs("PROVA 1: nessun punto da verificare, `pytest t.py` 26/26 passano")).toEqual([]);
  });
  it("senza niente di verificabile (nessun comando, percorso, file, hash, URL, intervallo o numero) è rifiutato", () => {
    expect(badClosingProofs("PROVA 1: ho controllato con calma la richiesta AGE-5208")).toHaveLength(1);
    expect(badClosingProofs("PROVA 1: controllato tutto, è giusto per macOS e Windows")).toHaveLength(1);
    expect(badClosingProofs("PROVA 1: pytest test_y passa (log AGE-1)")).toHaveLength(1);
  });
  it("casi reali di chiusura: accettati", () => {
    for (const ok of [
      "✅ 14 riunioni mai usate nei dati di training (0 riunioni, 0 battute, 0 7-gram in comune)",
      "44 prove su copia identica (dist+patch) tutte verdi (prove-esito.txt)",
      "commit 84e3708cd5 su origin/agenzia",
      "docs/flussi/aggiornamento.md aggiornato",
      "~/lavori/AGE-9/esito.txt",
      "C9-C12 verdi nel giro 18",
      "14 riunioni controllate",
      "pytest tests/x.py passa, fallisce su commit a1b2c3",
      "il server risponde 200 alla richiesta",
      "26/26 test passano ora",
      "versione pubblicata 0.4.8 per tutti",
    ]) expect(badClosingProofs(`PROVA 1: ${ok}`), ok).toEqual([]);
  });
  it("eccezioni strette: questi esiti negativi restano rifiutati", () => {
    for (const no of [
      "il collaudo fallisce su macOS 0.4.8 (giro 404)",
      "`pytest` fallisce, HEAD è rotto",
      "fallisce prima di tutto all'avvio (`pytest t.py`)",
      "è fallito, rifiutato da Apple (`pytest t.py` 12 righe)",
      "la PR #453 non passa (`pytest t.py`)",
    ]) expect(badClosingProofs(`PROVA 1: ${no}`), no).toHaveLength(1);
  });
  it("eccezioni ammesse: «rifiutato con 4xx», «risposta 4xx», fallisce su HEAD~1 / codice di prima / senza la patch / su commit", () => {
    for (const ok of [
      "il PATCH senza prove è rifiutato con 422 (`curl -X PATCH /api/issues/1`)",
      "non passa: risposta 422 dal server",
      "il server risponde 403 alla richiesta, il test fallisce con 403 (`pytest t.py`)",
      "`pytest t.py` fallisce su HEAD~1, passa con la patch",
      "`pytest t.py` non passa sul codice di prima",
      "`pytest t.py` fallisce senza la patch",
      "`pytest t.py` fallisce su commit a1b2c3d",
    ]) expect(badClosingProofs(`PROVA 1: ${ok}`), ok).toEqual([]);
  });
  it("sinonimi negativi", () => {
    for (const frase of ["fails", "FAIL", "failure", "non funziona", "non riuscito", "non riuscita", "in errore", "errore 503", "test rosso", "test rossi", "non andato a buon fine", "non andata a buon fine"]) {
      expect(badClosingProofs(`PROVA 1: \`pytest t.py\` ${frase} su macOS 0.4.8`), frase).toHaveLength(1);
    }
  });
  it("«perchè» con l'accento grave è accettato", () => {
    const t = { description: DESC, originKind: "manual", status: "in_progress" };
    expect(() => assertCancelReason(t, "Annullato perchè: la richiesta è stata sostituita da AGE-9 e non serve più")).not.toThrow();
  });
  it("due righe PROVA con lo stesso numero sono rifiutate", () => {
    const body = "PROVA 1: `pytest a.py` 26/26 passano\nPROVA 1: `pytest b.py` 26/26 passano\nPROVA 2: pytest tests/x passa, su HEAD~1 fallisce (log in /lavori/AGE-1)";
    expect(duplicateClosingProofs(body)).toEqual([1]);
    expect(() => assertClosingProofs(issue, body)).toThrow(/stesso numero|duplicat/i);
  });
  it("annullare un task regolato da agente richiede «Annullato perché:» di almeno 30 caratteri", () => {
    const t = { description: DESC, originKind: "manual", status: "in_progress" };
    expect(() => assertCancelReason(t, null)).toThrow(/Annullato perché/);
    expect(() => assertCancelReason(t, "Annullato perché: no")).toThrow(/30/);
    expect(() => assertCancelReason(t, "Annullato perché: la richiesta è stata sostituita da AGE-9 e non serve più")).not.toThrow();
    expect(() => assertCancelReason({ ...t, originKind: "stranded_issue_recovery" }, null)).not.toThrow();
    expect(() => assertCancelReason({ ...t, status: "cancelled" }, null)).not.toThrow();
  });
  it("il checkout di un task senza verifica non lancia: nel servizio issues il blocco vale solo per il passaggio a mano in lavorazione (AGE-9967)", () => {
    const src = readFileSync(new URL("./issues.ts", import.meta.url), "utf8");
    expect(src.match(/assertVerificaBeforeWork\(/g)).toHaveLength(1);
    expect(src).toMatch(/data\.status === "in_progress" && existing\.status !== "in_progress"\) \{\s*assertVerificaBeforeWork\(/);
  });
});


describe("PATCH con Verifica separata (AGE-5951)", () => {
  const existing = { description: DESC };
  it("una descrizione senza sezione non tocca la Verifica: il server la rimette uguale", () => {
    const out = evaluateVerificaPatch(existing, DESC, { description: "Fai un'altra cosa." });
    expect(out.kind).toBe("ok");
    expect(out.kind === "ok" && parseVerifica(out.description).text).toBe(parseVerifica(DESC).text);
  });
  it("la sezione uguale passa, quella cambiata o doppia è un tentativo", () => {
    expect(evaluateVerificaPatch(existing, DESC, { description: DESC.replace("Fai la cosa.", "Altro.") }).kind).toBe("ok");
    expect(evaluateVerificaPatch(existing, DESC, { description: DESC.replace("0.4.8", "0.4.9") })).toMatchObject({ kind: "tamper", campo: "descrizione" });
    expect(evaluateVerificaPatch(existing, DESC, { description: `${DESC}\n## Verifica\n- un'altra condizione lunga abbastanza` }).kind).toBe("tamper");
  });
  it("il campo verifica nel corpo è un tentativo se cambia il testo", () => {
    expect(evaluateVerificaPatch(existing, DESC, { verifica: "- versione 0.4.9 per tutti i sistemi operativi" })).toMatchObject({ kind: "tamper", campo: "verifica" });
    expect(evaluateVerificaPatch({ description: "senza" }, "senza", { verifica: "- qualsiasi cosa scritta qui lunga" }).kind).toBe("tamper");
  });
  it("la tabella vince: chi rimanda la sezione salvata (vecchia) non è punito, e la sezione torna quella autorevole", () => {
    const authoritative = { description: replaceVerificaSection(DESC, "- nuova condizione approvata e precisa qui") };
    const out = evaluateVerificaPatch(authoritative, DESC, { description: DESC });
    expect(out.kind).toBe("ok");
    expect(out.kind === "ok" && parseVerifica(out.description).text).toBe("- nuova condizione approvata e precisa qui");
  });
  it("prima Verifica su un task che non ce l'ha", () => {
    expect(evaluateVerificaPatch({ description: "senza" }, "senza", { description: `senza\n\n${OK}` }).kind).toBe("first");
  });
});
