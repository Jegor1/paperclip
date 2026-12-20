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
  it("done senza verifica è rifiutato, con verifica passa", () => {
    const old = { id: "i2", description: "senza", status: "in_progress", createdAt: new Date("2026-01-01"), originKind: "manual" };
    expect(() => assertVerificaOnUpdate(old, { status: "done" })).toThrow(/Chiusura rifiutata/);
    expect(() => assertVerificaOnUpdate(existing, { status: "done" })).not.toThrow();
    expect(() => assertVerificaOnUpdate({ ...old, originKind: "task_watchdog" }, { status: "done" })).not.toThrow();
  });
  it("la prima verifica di un task vecchio è ammessa, poi è immutabile; done e verifica insieme no", () => {
    const old = { id: "i3", description: "senza", status: "todo", createdAt: new Date("2026-01-01"), originKind: "manual" };
    expect(() => assertVerificaOnUpdate(old, { description: `senza\n\n${OK}` })).not.toThrow();
    expect(() => assertVerificaOnUpdate(old, { description: "senza\n\n## Verifica\n- TODO\n" })).toThrow(/non valida/);
    expect(() => assertVerificaOnUpdate(old, { description: `senza\n\n${OK}`, status: "done" })).toThrow(/Chiusura rifiutata/);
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
