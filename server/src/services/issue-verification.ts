// Verifica dei task (AGE-5163, regola di Jegor del 25/11/2026).
//
// Ogni task ha la sua verifica ("quando si può considerare fatto"). La verifica sta nella sezione
// «## Verifica» della descrizione del task, ed è immutabile: il server rifiuta ogni scrittura che la cambia,
// da qualsiasi via (PATCH, API diretta, MCP, import). Si cambia solo con una richiesta motivata approvata da
// un agente il cui modello è di un vendor diverso da quello di chi chiede (o da Jegor, board).
// Niente schema nuovo: le richieste sono righe di `approvals` (tipo «verification_change») collegate al task
// con `issue_approvals`.
import { createHash } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { agents, approvals, companies, issueApprovals, type Db } from "@paperclipai/db";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { getVerificaWriter, readStoredVerifica } from "./verifica-store.js";
import { logger } from "../middleware/logger.js";

export const VERIFICATION_APPROVAL_TYPE = "verification_change";
export const VERIFICA_HEADING = "## Verifica";

/** I task creati da questo momento in poi non possono essere lavorati senza verifica. I precedenti si chiudono con prove. */
export const VERIFICA_OBBLIGATORIA_DAL = new Date(process.env.PAPERCLIP_VERIFICA_DAL ?? "2026-11-25T00:00:00.000Z");

/** Origini dei task a cui si applica la regola. Recuperi, watchdog e simili, creati dal sistema, ne sono fuori. */
const REGULATED_ORIGINS = new Set(["manual", "routine_execution"]);

export const VERIFICA_HOWTO =
  "Scrivi nella descrizione una sezione «## Verifica» con un elenco di condizioni controllabili da un altro "
  + "(cosa si guarda, dove, esito atteso), per esempio:\n"
  + "## Verifica\n- versione.php risponde 0.4.8 per macOS e Windows\n- il test X passa e fallisce sul codice di prima\n"
  + "Con pc.crea_task(titolo, testo=..., verifica=[...]) o paperclipai issue create --description \"...\\n\\n## Verifica\\n- ...\".";

// ---------------------------------------------------------------------------------------------------------------
// Lettura della sezione

const HEADING_RE = /^ {0,3}##[ \t]+verifica[ \t]*#*[ \t]*$/i;
const H1_H2_RE = /^ {0,3}#{1,2}(?:[ \t]|$)/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

export type VerificaSection = {
  /** quante sezioni «## Verifica» ci sono (fuori dai blocchi di codice) */
  count: number;
  /** testo normalizzato della prima, null se non c'è */
  text: string | null;
  /** righe [start, end) occupate dalla prima, intestazione compresa */
  start: number;
  end: number;
  lines: string[];
};

export function normalizeVerificaText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .trim();
}

export function parseVerifica(description: string | null | undefined): VerificaSection {
  const lines = (description ?? "").replace(/\r\n?/g, "\n").split("\n");
  let count = 0;
  let start = -1;
  let end = -1;
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence !== null) continue;
    if (HEADING_RE.test(line)) {
      count += 1;
      if (start === -1) start = i;
      else if (end === -1) end = i;
      continue;
    }
    if (start !== -1 && end === -1 && H1_H2_RE.test(line)) end = i;
  }
  if (start === -1) return { count: 0, text: null, start: -1, end: -1, lines };
  if (end === -1) end = lines.length;
  const text = normalizeVerificaText(lines.slice(start + 1, end).join("\n"));
  return { count, text, start, end, lines };
}

export function verificaHash(text: string): string {
  return createHash("sha256").update(normalizeVerificaText(text)).digest("hex");
}

const PLACEHOLDER_RE = /^(todo|tbd|tba|n\/?a|da definire|da completare|da scrivere|da decidere|\.{2,}|…|-+|x+)\.?$/i;

/** Controlla che il testo sia una verifica vera e non un segnaposto. Restituisce il motivo del rifiuto, o null. */
export function validateVerificaText(text: string | null | undefined): string | null {
  const normalized = normalizeVerificaText(text ?? "");
  if (!normalized) return "la sezione «## Verifica» è vuota";
  const items = normalized
    .split("\n")
    .map((line) => /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/.exec(line)?.[1] ?? null)
    .filter((item): item is string => item !== null);
  if (items.length === 0) return "la verifica deve essere un elenco di condizioni (righe che iniziano con «- » o «1. »)";
  const real = items.filter((item) => !PLACEHOLDER_RE.test(item.trim()));
  if (real.length === 0) return "le condizioni sono segnaposto («da definire», «TODO», …)";
  const substantial = real.filter((item) => item.trim().length >= 25 && item.trim().split(/\s+/).length >= 4);
  if (substantial.length === 0) {
    return "ogni condizione deve dire cosa si guarda, dove e con quale esito atteso (almeno 4 parole e 25 caratteri)";
  }
  return null;
}

/** Sostituisce il corpo della prima sezione «## Verifica» (o la aggiunge in fondo se manca). */
export function replaceVerificaSection(description: string | null | undefined, newText: string): string {
  const parsed = parseVerifica(description);
  const body = normalizeVerificaText(newText);
  if (parsed.start === -1) {
    const base = (description ?? "").replace(/\s+$/g, "");
    return `${base}${base ? "\n\n" : ""}${VERIFICA_HEADING}\n\n${body}\n`;
  }
  const before = parsed.lines.slice(0, parsed.start);
  const after = parsed.lines.slice(parsed.end);
  const out = [...before, VERIFICA_HEADING, "", ...body.split("\n"), ""];
  if (after.length > 0) out.push(...after);
  return out.join("\n").replace(/\n+$/g, "\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Vendor del modello di un agente

const PREFIX_VENDOR: Record<string, string> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  qwen: "alibaba",
  alibaba: "alibaba",
  xiaomi: "xiaomi",
  mistralai: "mistral",
  mistral: "mistral",
  "meta-llama": "meta",
  meta: "meta",
  deepseek: "deepseek",
  "x-ai": "xai",
  xai: "xai",
  moonshotai: "moonshot",
  "z-ai": "zhipu",
  minimax: "minimax",
};

const MODEL_PATTERNS: Array<[RegExp, string]> = [
  [/(^|[^a-z])(claude|opus|sonnet|haiku)([^a-z]|$)/, "anthropic"],
  [/(^|[^a-z])(gpt|chatgpt|codex|o[1-9])([^a-z0-9]|$)/, "openai"],
  [/gemini|gemma/, "google"],
  [/qwen|qwq/, "alibaba"],
  [/mimo/, "xiaomi"],
  [/mistral|codestral|devstral|magistral/, "mistral"],
  [/deepseek/, "deepseek"],
  [/llama/, "meta"],
  [/grok/, "xai"],
  [/kimi/, "moonshot"],
  [/glm/, "zhipu"],
  [/minimax/, "minimax"],
];

const ADAPTER_VENDOR: Record<string, string> = {
  claude_local: "anthropic",
  codex_local: "openai",
  gemini_local: "google",
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function vendorOfModel(model: string | null | undefined): string | null {
  const m = (model ?? "").trim().toLowerCase();
  if (!m) return null;
  if (m.includes("/")) {
    const prefix = m.split("/")[0]!;
    if (PREFIX_VENDOR[prefix]) return PREFIX_VENDOR[prefix]!;
  }
  for (const [pattern, vendor] of MODEL_PATTERNS) if (pattern.test(m)) return vendor;
  if (m.includes("/")) return m.split("/")[0]!;
  return null;
}

function plainEnvValue(env: Record<string, unknown>, key: string): string | null {
  const raw = env[key];
  if (typeof raw === "string") return raw;
  const rec = asRecord(raw);
  return rec.type === "plain" && typeof rec.value === "string" ? rec.value : null;
}

/**
 * Vendor del modello con cui gira un agente, ricavati dalla configurazione (adapter e modello).
 * Sono un INSIEME: gli agenti Claude del pool «locale» (claude-locale) girano sul motore AI locale (Qwen, Alibaba)
 * ma, se il motore non risponde, il giro passa ad Anthropic; i loro vendor sono quindi {alibaba, anthropic}.
 * Due agenti sono di vendor diversi solo se i loro insiemi non hanno niente in comune.
 * `adapterConfig.vendor` (o `.vendors`) forza il valore.
 */
export function vendorsOfAgent(agent: { adapterType: string | null; adapterConfig: unknown }): string[] {
  const cfg = asRecord(agent.adapterConfig);
  const forced = Array.isArray(cfg.vendors) ? cfg.vendors : typeof cfg.vendor === "string" ? [cfg.vendor] : null;
  if (forced) {
    const list = forced.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim().toLowerCase());
    if (list.length > 0) return [...new Set(list)].sort();
  }
  const adapterType = agent.adapterType ?? "";
  const set = new Set<string>();
  const byModel = vendorOfModel(typeof cfg.model === "string" ? cfg.model : null);
  const byAdapter = ADAPTER_VENDOR[adapterType] ?? null;
  if (byModel) set.add(byModel);
  else if (byAdapter) set.add(byAdapter);
  else set.add(`sconosciuto:${adapterType || "?"}`);
  if (adapterType === "claude_local") {
    const exe = plainEnvValue(asRecord(cfg.env), "CLAUDE_CODE_EXECUTABLE") ?? "";
    const wrapper = exe.split("/").pop() ?? "";
    if (/locale/.test(wrapper)) {
      set.add("alibaba");
      set.add("anthropic"); // ripiego del lanciatore
    } else if (/mimo/.test(wrapper)) {
      set.add("xiaomi");
      set.add("anthropic");
    }
  }
  return [...set].sort();
}

export function vendorsOverlap(a: string[], b: string[]): boolean {
  const set = new Set(a);
  return b.some((v) => set.has(v));
}

// ---------------------------------------------------------------------------------------------------------------
// Controlli sulle scritture dei task (chiamati da issueService)

type IssueLike = {
  id?: string;
  description: string | null;
  status: string;
  createdAt: Date | string;
  originKind?: string | null;
  identifier?: string | null;
};

/**
 * La regola vale solo per le company che la accendono (`companies.require_issue_verification`, spenta per default:
 * Paperclip si comporta come la versione ufficiale). Da noi la accende la migrazione 0599.
 */
export async function companyRequiresIssueVerification(db: Pick<Db, "select">, companyId: string): Promise<boolean> {
  // I db finti dei test di rotta senza select non hanno company: la regola resta spenta, come per default.
  if (typeof (db as { select?: unknown }).select !== "function") return false;
  const [row] = await db
    .select({ required: companies.requireIssueVerification })
    .from(companies)
    .where(eq(companies.id, companyId));
  return row?.required === true;
}

function isRegulated(originKind: string | null | undefined): boolean {
  return REGULATED_ORIGINS.has(originKind ?? "manual");
}

function isNewTask(createdAt: Date | string): boolean {
  return new Date(createdAt).getTime() >= VERIFICA_OBBLIGATORIA_DAL.getTime();
}

/** Cambi di verifica approvati e in corso di applicazione: issueId → testo normalizzato approvato. Solo in memoria. */
const approvedChanges = new Map<string, string>();

export async function withApprovedVerificaChange<T>(issueId: string, approvedText: string, fn: () => Promise<T>): Promise<T> {
  approvedChanges.set(issueId, normalizeVerificaText(approvedText));
  try {
    return await fn();
  } finally {
    approvedChanges.delete(issueId);
  }
}

/** Una Verifica senza condizioni (vuota o solo testo libero) non dice quando il task è fatto: per chiudere vale come assente (AGE-6934). */
function haCondizioni(parsed: VerificaSection): boolean {
  return parsed.count > 0 && verificaItems(parsed.text).length > 0;
}

/** Un task creato da un agente deve nascere con la sua verifica. Chi non è un agente (Jegor, routine) non viene respinto. */
export function assertVerificaOnCreate(data: { createdByAgentId?: string | null; description?: string | null; originKind?: string | null }) {
  if (!data.createdByAgentId || !isRegulated(data.originKind)) return;
  const parsed = parseVerifica(data.description);
  if (parsed.count === 0) {
    throw unprocessable(
      "Task rifiutato: manca la verifica (regola di Jegor, AGE-5163). Ogni task nasce con la sezione «## Verifica» che dice quando si può considerare fatto.\n"
        + VERIFICA_HOWTO,
      { code: "verifica_mancante" },
    );
  }
  if (parsed.count > 1) {
    throw unprocessable("Task rifiutato: ci sono più sezioni «## Verifica». Ne serve una sola.", { code: "verifica_duplicata" });
  }
  const problem = validateVerificaText(parsed.text);
  if (problem) {
    throw unprocessable(`Task rifiutato: verifica non valida, ${problem}.\n${VERIFICA_HOWTO}`, { code: "verifica_non_valida" });
  }
}

/**
 * Aggiornamento di un task esistente:
 *  - la verifica (se c'è) non cambia: né testo, né cancellazione, né duplicati;
 *  - se non c'è (task vecchi, o richieste di Jegor arrivate senza), la si può scrivere UNA volta, valida;
 *  - `done` senza verifica solo per i task anteriori al 25/11, con prove di chiusura controllate a parte.
 */
export function assertVerificaOnUpdate(existing: IssueLike, patch: { description?: string | null; status?: string }) {
  const before = parseVerifica(existing.description);
  const regulated = isRegulated(existing.originKind);
  if (patch.description !== undefined) {
    const after = parseVerifica(patch.description);
    if (before.count > 0) {
      const approved = approvedChanges.get(existing.id ?? "");
      const same = after.count === before.count && after.text === before.text;
      const isApproved = approved !== undefined && after.count === 1 && after.text === approved;
      if (!same && !isApproved) {
        throw forbidden(
          "Modifica rifiutata: la verifica del task è immutabile (regola di Jegor, AGE-5163). Non si cambia né via descrizione, né via documenti, né via API. "
            + "Se va davvero cambiata: richiesta motivata, approvata da un agente di un vendor diverso dal tuo "
            + "(pc.chiedi_modifica_verifica(task, proposta, motivo, approvatore) oppure POST /api/issues/<id>/verifica/richieste).",
          { code: "verifica_immutabile" },
        );
      }
    } else if (after.count > 0) {
      // prima scrittura su un task che non ce l'ha (ammessa una volta: dopo diventa immutabile)
      if (after.count > 1) throw unprocessable("Ci sono più sezioni «## Verifica». Ne serve una sola.", { code: "verifica_duplicata" });
      const problem = validateVerificaText(after.text);
      if (problem) throw unprocessable(`Verifica non valida, ${problem}.\n${VERIFICA_HOWTO}`, { code: "verifica_non_valida" });
    }
  }
  if (patch.status === "done" && existing.status !== "done" && regulated && !haCondizioni(before) && isNewTask(existing.createdAt)) {
    throw unprocessable(
      "Chiusura rifiutata: il task non ha la verifica, quindi non si può dire quando è fatto (regola di Jegor, AGE-5163). "
        + "Scrivi prima la sezione «## Verifica» nella descrizione (ammessa una volta sola, poi è immutabile), "
        + "riporta nel commento la prova di ogni condizione e solo dopo chiudi.\n" + VERIFICA_HOWTO,
      { code: "verifica_mancante_per_done" },
    );
  }
}

export type VerificaPatchOutcome =
  | { kind: "none" }
  | { kind: "ok"; description: string | null }
  | { kind: "first"; description: string; testo: string }
  | { kind: "tamper"; proposta: string; campo: "descrizione" | "verifica" };

/**
 * PATCH di un task (AGE-5951). `existing.description` è già allineata alla Verifica autorevole, `rawDescription`
 * è quella salvata. Una descrizione senza sezione non tocca la Verifica: il server la rimette uguale. Una sezione
 * uguale alla Verifica (o a quella salvata, se l'app la mostrava vecchia) passa. Ogni altro testo, o il campo
 * `verifica` nel corpo, è un tentativo di modificarla.
 */
export function evaluateVerificaPatch(
  existing: { description: string | null },
  rawDescription: string | null,
  patch: { description?: string | null; verifica?: unknown },
): VerificaPatchOutcome {
  const current = parseVerifica(existing.description);
  if (patch.verifica !== undefined) {
    const proposta = typeof patch.verifica === "string" ? normalizeVerificaText(patch.verifica) : JSON.stringify(patch.verifica);
    if (current.count === 0 || proposta !== current.text) return { kind: "tamper", proposta, campo: "verifica" };
  }
  if (patch.description === undefined) return { kind: "none" };
  const next = parseVerifica(patch.description);
  if (current.count === 0) {
    return next.count > 0 && patch.description
      ? { kind: "first", description: patch.description, testo: next.text ?? "" }
      : { kind: "ok", description: patch.description };
  }
  const raw = parseVerifica(rawDescription);
  const echoesCurrent = next.count === 1 && next.text === current.text;
  const echoesSaved = next.count === 1 && raw.count === 1 && next.text === raw.text;
  if (next.count === 0 || echoesCurrent || echoesSaved) {
    return {
      kind: "ok",
      description: echoesCurrent ? patch.description : replaceVerificaSection(patch.description, current.text ?? ""),
    };
  }
  return { kind: "tamper", proposta: next.count === 1 ? (next.text ?? "") : (patch.description ?? ""), campo: "descrizione" };
}

/**
 * Un task nuovo (creato dopo l'entrata in vigore) arrivato senza verifica non si porta «in lavorazione» a mano
 * finché qualcuno non la scrive. Vale per chi sposta lo stato (umani, API); NON si applica al checkout di un
 * agente né alla preparazione della sua run (AGE-9967): l'agente deve poter partire, e la prima cosa che fa è
 * scrivere la verifica (vedi `verificaDaScrivereNota`). Il blocco che conta resta quello sulla chiusura.
 */
export function assertVerificaBeforeWork(existing: IssueLike, required = true) {
  if (!required || !verificaDaScrivere(existing)) return;
  throw unprocessable(
    `${existing.identifier ?? "Il task"} è arrivato senza verifica (richiesta di Jegor o routine): prima di lavorarlo scrivi tu la sezione «## Verifica» `
      + "nella descrizione, con condizioni controllabili da un altro e ricavate da ciò che è stato chiesto (ammessa una volta sola, poi è immutabile).\n"
      + VERIFICA_HOWTO,
    { code: "verifica_da_completare" },
  );
}

function verificaDaScrivere(existing: IssueLike): boolean {
  return isRegulated(existing.originKind) && isNewTask(existing.createdAt) && parseVerifica(existing.description).count === 0;
}

/**
 * Istruzione per l'agente che si sveglia su un task nuovo e regolato senza «## Verifica» (AGE-9967).
 * Viaggia nel testo del task che l'agente riceve a ogni sveglia: ricostruita ogni volta dallo stato del task,
 * quindi idempotente (nessun commento da duplicare) e sparisce da sola appena la verifica è scritta.
 */
export function verificaDaScrivereNota(existing: IssueLike): string | null {
  if (!verificaDaScrivere(existing)) return null;
  return (
    `\n\n## Prima di tutto: scrivi la verifica\n`
    + `${existing.identifier ?? "Questo task"} è arrivato senza la sezione «## Verifica» (regola AGE-5163). `
    + "Per prima cosa, prima di qualsiasi altro lavoro, aggiorna la descrizione del task aggiungendo la sezione «## Verifica» "
    + "con condizioni controllabili da un altro, ricavate da ciò che è stato chiesto (ammessa una volta sola, poi è immutabile). "
    + "Senza di essa il task non si può chiudere.\n"
    + VERIFICA_HOWTO
    + "\n"
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Richieste di modifica e approvazione

export type VerificationChangePayload = {
  issueId: string;
  issueIdentifier: string | null;
  attuale: string;
  attualeHash: string;
  proposta: string;
  propostaHash: string;
  motivo: string;
  richiedente: { agentId: string | null; userId: string | null; nome: string | null; vendor: string[] | null };
  approvatoreIndicato: { agentId: string; nome: string; vendor: string[] } | null;
  decisione?: {
    esito: "approvata" | "respinta";
    motivazione: string;
    approvatore: { agentId: string | null; userId: string | null; nome: string | null; vendor: string[] | null; board: boolean };
    alle: string;
  };
};

const MIN_REASON_CHARS = 30;

/** Chi può riassegnare una richiesta Verifica (AGE-12128): Direzione (ruolo ceo o nome «Direzione…») e CTO. */
export function canReassignVerificationRequest(agent: { role: string | null; name: string }): boolean {
  const role = (agent.role ?? "").toLowerCase();
  return role === "ceo" || role === "cto" || /^(direzione|cto)\b/i.test(agent.name.trim());
}

export type VerificationActor = { agentId?: string | null; userId?: string | null };

export function issueVerificationService(db: Db, deps: {
  /** applica la nuova descrizione al task (passa dal controllo, con il cambio approvato) */
  applyDescription: (issueId: string, description: string, actor: VerificationActor) => Promise<unknown>;
}) {
  async function agentRow(agentId: string) {
    return db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
  }

  async function requestsFor(issueId: string) {
    const rows = await db
      .select({ approval: approvals })
      .from(issueApprovals)
      .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
      .where(and(eq(issueApprovals.issueId, issueId), eq(approvals.type, VERIFICATION_APPROVAL_TYPE)))
      .orderBy(desc(approvals.createdAt));
    return rows.map((r) => r.approval);
  }

  async function eligibleApprovers(companyId: string, requesterVendors: string[], requesterAgentId: string | null) {
    const rows = await db.select().from(agents).where(and(eq(agents.companyId, companyId)));
    return rows
      .filter((a) => a.status !== "terminated" && a.status !== "pending_approval" && a.id !== requesterAgentId)
      .map((a) => ({ id: a.id, nome: a.name, vendor: vendorsOfAgent(a), stato: a.status }))
      .filter((a) => !vendorsOverlap(a.vendor, requesterVendors));
  }

  return {
    requestsFor,
    eligibleApprovers,

    async state(issue: { id: string; companyId: string; description: string | null }, viewerAgentId: string | null) {
      const parsed = parseVerifica(issue.description);
      const viewer = viewerAgentId ? await agentRow(viewerAgentId) : null;
      const viewerVendors = viewer ? vendorsOfAgent(viewer) : null;
      return {
        verifica: { presente: parsed.count > 0, testo: parsed.text, hash: parsed.text ? verificaHash(parsed.text) : null },
        richieste: (await requestsFor(issue.id)).map((a) => ({ id: a.id, stato: a.status, creataIl: a.createdAt, ...(a.payload as object) })),
        ...(viewerVendors
          ? { tuoiVendor: viewerVendors, approvatoriIdonei: await eligibleApprovers(issue.companyId, viewerVendors, viewerAgentId) }
          : {}),
      };
    },

    async requestChange(input: {
      issue: { id: string; companyId: string; identifier: string | null; description: string | null };
      actor: VerificationActor;
      proposta: string;
      motivo: string;
      approvatoreAgentId?: string | null;
    }) {
      const { issue, actor } = input;
      const current = parseVerifica(issue.description);
      if (current.count === 0) {
        throw unprocessable(
          "Il task non ha ancora una verifica: non serve una richiesta, scrivila nella descrizione (ammessa una volta sola).\n" + VERIFICA_HOWTO,
          { code: "verifica_assente" },
        );
      }
      const proposta = normalizeVerificaText(input.proposta ?? "");
      const motivo = (input.motivo ?? "").trim();
      const problem = validateVerificaText(proposta);
      if (problem) throw unprocessable(`Proposta non valida: ${problem}.`, { code: "verifica_non_valida" });
      if (proposta === current.text) throw unprocessable("La proposta è identica alla verifica attuale.", { code: "verifica_uguale" });
      if (motivo.length < MIN_REASON_CHARS) {
        throw unprocessable(`Il motivo è obbligatorio e deve spiegare perché (almeno ${MIN_REASON_CHARS} caratteri).`, { code: "motivo_mancante" });
      }
      const open = (await requestsFor(issue.id)).find((a) => a.status === "pending");
      if (open) throw conflict("C'è già una richiesta di modifica in attesa su questo task.", { code: "richiesta_gia_aperta", requestId: open.id });

      let requester: { agentId: string | null; userId: string | null; nome: string | null; vendor: string[] | null };
      let indicated: VerificationChangePayload["approvatoreIndicato"] = null;
      if (actor.agentId) {
        const me = await agentRow(actor.agentId);
        if (!me || me.companyId !== issue.companyId) throw forbidden("Agente non valido per questo task");
        const vendor = vendorsOfAgent(me);
        requester = { agentId: me.id, userId: null, nome: me.name, vendor };
        if (!input.approvatoreAgentId) {
          const idonei = await eligibleApprovers(issue.companyId, vendor, me.id);
          throw unprocessable(
            "Indica l'approvatore: un agente di un vendor diverso dal tuo (" + vendor.join("+") + "). Idonei: "
              + (idonei.map((a) => `${a.nome} [${a.id}] (${a.vendor.join("+")})`).join("; ") || "nessuno, serve Jegor"),
            { code: "approvatore_mancante", idonei },
          );
        }
        const approver = await agentRow(input.approvatoreAgentId);
        if (!approver || approver.companyId !== issue.companyId || approver.status === "terminated") {
          throw unprocessable("Approvatore non valido (assente o dismesso).", { code: "approvatore_non_valido" });
        }
        if (approver.id === me.id) throw unprocessable("Non puoi approvare una tua richiesta.", { code: "autoapprovazione" });
        const approverVendor = vendorsOfAgent(approver);
        if (vendorsOverlap(vendor, approverVendor)) {
          throw unprocessable(
            `Rifiutata: ${approver.name} gira su un modello dello stesso vendor (${approverVendor.join("+")}) del tuo (${vendor.join("+")}). `
              + "L'approvatore deve essere di un vendor diverso.",
            { code: "stesso_vendor" },
          );
        }
        indicated = { agentId: approver.id, nome: approver.name, vendor: approverVendor };
      } else {
        requester = { agentId: null, userId: actor.userId ?? null, nome: null, vendor: null };
      }

      const payload: VerificationChangePayload = {
        issueId: issue.id,
        issueIdentifier: issue.identifier,
        attuale: current.text ?? "",
        attualeHash: verificaHash(current.text ?? ""),
        proposta,
        propostaHash: verificaHash(proposta),
        motivo,
        richiedente: requester,
        approvatoreIndicato: indicated,
      };
      return db.transaction(async (tx) => {
        const [approval] = await tx
          .insert(approvals)
          .values({
            companyId: issue.companyId,
            type: VERIFICATION_APPROVAL_TYPE,
            requestedByAgentId: requester.agentId,
            requestedByUserId: requester.userId,
            status: "pending",
            payload: payload as unknown as Record<string, unknown>,
          })
          .returning();
        await tx.insert(issueApprovals).values({
          companyId: issue.companyId,
          issueId: issue.id,
          approvalId: approval!.id,
          linkedByAgentId: requester.agentId,
          linkedByUserId: requester.userId,
        });
        return { approval: approval!, payload };
      });
    },

    /**
     * Riassegna una richiesta pendente a un altro approvatore (AGE-12128). Proposta, motivo e hash restano quelli;
     * cambia solo `approvatoreIndicato`. Consentita a Direzione e CTO (e a Jegor); il nuovo approvatore deve avere
     * un vendor diverso dal richiedente e non può essere il richiedente.
     */
    async reassign(input: {
      issue: { id: string; companyId: string };
      requestId: string;
      approvatoreAgentId: string;
      motivo: string;
      actor: VerificationActor;
      isBoard: boolean;
    }) {
      const { issue, actor } = input;
      const motivo = input.motivo.trim();
      if (motivo.length < MIN_REASON_CHARS) {
        throw unprocessable(`Il motivo della riassegnazione deve avere almeno ${MIN_REASON_CHARS} caratteri.`, { code: "motivo_corto" });
      }
      let by: { agentId: string | null; userId: string | null; nome: string | null };
      if (actor.agentId) {
        const me = await agentRow(actor.agentId);
        if (!me || me.companyId !== issue.companyId) throw forbidden("Agente non valido.");
        if (!canReassignVerificationRequest(me)) {
          throw forbidden("La riassegnazione di una richiesta Verifica spetta a Direzione e CTO.", { code: "riassegna_non_consentita" });
        }
        by = { agentId: me.id, userId: null, nome: me.name };
      } else if (input.isBoard) {
        by = { agentId: null, userId: actor.userId ?? null, nome: null };
      } else {
        throw forbidden("Non autorizzato.");
      }
      const request = (await requestsFor(issue.id)).find((a) => a.id === input.requestId);
      if (!request) throw notFound("Richiesta di modifica non trovata su questo task");
      if (request.status !== "pending") throw conflict(`La richiesta è già ${request.status}.`, { code: "richiesta_chiusa" });
      const payload = request.payload as unknown as VerificationChangePayload;
      const approver = await agentRow(input.approvatoreAgentId);
      if (!approver || approver.companyId !== issue.companyId || approver.status === "terminated" || approver.status === "pending_approval") {
        throw unprocessable("Approvatore non valido (assente o dismesso).", { code: "approvatore_non_valido" });
      }
      if (payload.richiedente.agentId && approver.id === payload.richiedente.agentId) {
        throw unprocessable("Non puoi indicare il richiedente come approvatore.", { code: "autoapprovazione" });
      }
      const approverVendor = vendorsOfAgent(approver);
      const requesterVendor = payload.richiedente.vendor ?? [];
      if (vendorsOverlap(approverVendor, requesterVendor)) {
        throw unprocessable(
          `Rifiutata: ${approver.name} gira su un modello dello stesso vendor (${approverVendor.join("+")}) del richiedente (${requesterVendor.join("+")}). `
            + "L'approvatore deve essere di un vendor diverso.",
          { code: "stesso_vendor" },
        );
      }
      const precedente = payload.approvatoreIndicato;
      const nuovo = { agentId: approver.id, nome: approver.name, vendor: approverVendor };
      const next = { ...payload, approvatoreIndicato: nuovo } as Record<string, unknown>;
      const storico = Array.isArray((payload as any).riassegnazioni) ? (payload as any).riassegnazioni : [];
      next.riassegnazioni = [...storico, { da: precedente, a: nuovo, da_chi: by, motivo, alle: new Date().toISOString() }];
      // il risveglio riparte da zero per il nuovo approvatore
      delete next.risveglio;
      const updated = await db
        .update(approvals)
        .set({ payload: next, updatedAt: new Date() })
        .where(and(eq(approvals.id, request.id), eq(approvals.status, "pending")))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!updated) throw conflict("La richiesta è stata decisa nel frattempo.", { code: "richiesta_chiusa" });
      return { approval: updated, payload: next as unknown as VerificationChangePayload, precedente, nuovo, by };
    },

    async decide(input: {
      issue: { id: string; companyId: string; identifier: string | null; description: string | null };
      requestId: string;
      decision: "approva" | "respingi";
      motivazione: string;
      actor: VerificationActor;
      isBoard: boolean;
    }) {
      const { issue, actor } = input;
      const motivazione = (input.motivazione ?? "").trim();
      if (motivazione.length < MIN_REASON_CHARS) {
        throw unprocessable(`La motivazione scritta è obbligatoria (almeno ${MIN_REASON_CHARS} caratteri), anche per respingere.`, { code: "motivazione_mancante" });
      }
      const request = (await requestsFor(issue.id)).find((a) => a.id === input.requestId);
      if (!request) throw notFound("Richiesta di modifica non trovata su questo task");
      if (request.status !== "pending") throw conflict(`La richiesta è già ${request.status}.`, { code: "richiesta_chiusa" });
      const payload = request.payload as unknown as VerificationChangePayload;

      let approver: NonNullable<VerificationChangePayload["decisione"]>["approvatore"];
      if (input.isBoard) {
        approver = { agentId: null, userId: actor.userId ?? null, nome: null, vendor: null, board: true };
      } else {
        if (!actor.agentId) throw forbidden("Solo un agente idoneo o Jegor possono decidere");
        const me = await agentRow(actor.agentId);
        if (!me || me.companyId !== issue.companyId || me.status === "terminated") throw forbidden("Agente non valido");
        if (me.id === request.requestedByAgentId) throw forbidden("Non puoi decidere una tua richiesta.");
        if (payload.approvatoreIndicato && payload.approvatoreIndicato.agentId !== me.id) {
          throw forbidden(`La richiesta è indirizzata a ${payload.approvatoreIndicato.nome}.`);
        }
        const myVendor = vendorsOfAgent(me);
        const requesterVendor = payload.richiedente.vendor ?? [];
        if (vendorsOverlap(myVendor, requesterVendor)) {
          throw forbidden(
            `Rifiutato: tu giri su un modello dello stesso vendor (${myVendor.join("+")}) di chi ha chiesto (${requesterVendor.join("+")}). `
              + "Decide un agente di un vendor diverso, oppure Jegor.",
            { code: "stesso_vendor" },
          );
        }
        approver = { agentId: me.id, userId: null, nome: me.name, vendor: myVendor, board: false };
      }

      const approve = input.decision === "approva";
      if (approve) {
        const live = parseVerifica(issue.description);
        if (live.count === 0 || verificaHash(live.text ?? "") !== payload.attualeHash) {
          throw conflict("La verifica del task non è più quella su cui si basava la richiesta: va rifatta.", { code: "verifica_cambiata" });
        }
      }
      const now = new Date();
      const decisione: NonNullable<VerificationChangePayload["decisione"]> = {
        esito: approve ? "approvata" : "respinta",
        motivazione,
        approvatore: approver,
        alle: now.toISOString(),
      };
      // chiusura della richiesta (una sola decisione: l'UPDATE vale solo se è ancora in attesa)
      const closed = await db
        .update(approvals)
        .set({
          status: approve ? "approved" : "rejected",
          payload: { ...payload, decisione } as unknown as Record<string, unknown>,
          decisionNote: motivazione,
          decidedByUserId: approver.board ? (approver.userId ?? "board") : null,
          decidedAt: now,
          updatedAt: now,
        })
        .where(and(eq(approvals.id, request.id), inArray(approvals.status, ["pending"])))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!closed) throw conflict("La richiesta è stata decisa nel frattempo.", { code: "richiesta_chiusa" });

      if (approve) {
        const reopen = () => db
          .update(approvals)
          .set({ status: "pending", payload: payload as unknown as Record<string, unknown>, decisionNote: null, decidedByUserId: null, decidedAt: null, updatedAt: new Date() })
          .where(eq(approvals.id, request.id));
        const next = replaceVerificaSection(issue.description, payload.proposta);
        const applyCopy = () => withApprovedVerificaChange(issue.id, payload.proposta, () => deps.applyDescription(issue.id, next, actor));
        // Verifica separata (AGE-5951): se il task ha la riga in tabella, la cambia solo la connessione esclusiva, e
        // quella scrittura è il punto in cui la modifica è applicata. Prima, un errore rimette la richiesta in attesa;
        // dopo, la richiesta resta approvata come la tabella, e la copia nella descrizione che non riesce si riallinea
        // alla lettura (withAuthoritativeVerifica): tabella e stato della richiesta non divergono mai.
        if (await readStoredVerifica(db, issue.id)) {
          try {
            const writer = getVerificaWriter();
            if (!writer) {
              throw unprocessable("La Verifica di questo task si cambia solo con la connessione di crea-task, che su questo server non è configurata.",
                { code: "verifica_scrittura_non_configurata" });
            }
            await writer.updateApproved({ issueId: issue.id, testo: payload.proposta, approvalId: request.id });
          } catch (error) {
            await reopen();
            throw error;
          }
          await applyCopy().catch((error) =>
            logger.error({ err: error, issueId: issue.id, approvalId: request.id },
              "Verifica cambiata in tabella, copia nella descrizione non riuscita: si riallinea alla lettura"));
        } else {
          // regola della descrizione (AGE-5163): la modifica è la descrizione stessa, se non riesce la richiesta torna in attesa
          try {
            await applyCopy();
          } catch (error) {
            await reopen();
            throw error;
          }
        }
      }
      return { approval: closed, payload: { ...payload, decisione }, requesterAgentId: request.requestedByAgentId };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Prova di chiusura: per chiudere (done) il commento di chiusura riporta la prova di OGNI condizione.
// Scelta (AGE-5163, dopo AGE-5161 chiuso il 25/11 senza che nessuna condizione fosse soddisfatta): il server non può
// giudicare se la prova è vera, ma può impedire una chiusura senza prove dichiarate. Formato fisso, una riga per condizione:
//   PROVA 1: <comando, file, URL o numero che la dimostra>
// Serve una PROVA per ogni condizione obbligatoria o per una delle alternative (numerate 1..N), lunga almeno 20 caratteri.
// Jegor (board) chiude senza questo vincolo.

export function verificaItems(text: string | null | undefined): string[] {
  return normalizeVerificaText(text ?? "")
    .split("\n")
    .map((line) => /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/.exec(line)?.[1] ?? null)
    .filter((item): item is string => item !== null);
}

/** Ogni gruppo richiede una prova; «Oppure» unisce la condizione alla precedente. */
function closingProofGroups(text: string | null | undefined): number[][] {
  const groups: number[][] = [];
  let next = 0;
  let pendingAlternative = false;
  for (const line of normalizeVerificaText(text ?? "").split("\n")) {
    if (/^\s*(?:\*\*)?oppure\s*:?(?:\*\*)?\s*$/i.test(line)) {
      pendingAlternative = true;
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/.exec(line)?.[1];
    if (!item) {
      if (line.trim()) pendingAlternative = false;
      continue;
    }
    next += 1;
    if (groups.length > 0 && (pendingAlternative || /^oppure\b/i.test(item))) {
      groups[groups.length - 1]!.push(next);
    } else {
      groups.push([next]);
    }
    pendingAlternative = false;
  }
  return groups;
}

// Chiusura vera (AGE-5208): una prova che ammette di non aver passato il controllo non chiude niente, e una prova
// senza niente da controllare è una frase, non una prova. Un esito negativo è però ammesso quando è la prova di un
// controllo che rifiuta: nella STESSA frase c'è un codice 4xx, «rifiutat…» o il riferimento al codice di prima.
const PROVA_NEGATIVA: Array<[RegExp, string]> = [
  [/non\s+(?:è\s+|sono\s+)?passat[oaie]\b/i, "non passato"],
  [/non\s+passa(?:no)?\b/i, "non passa"],
  [/\bfallit[oaie]\b/i, "fallito"],
  [/\bfallisc(?:e|ono)\b/i, "fallisce"],
  [/\bfail\w*/i, "fail/failed"],
  [/non\s+(?:è\s+|sono\s+)?verificat[oaie]\b/i, "non verificato"],
  [/non\s+(?:è\s+|sono\s+)?superat[oaie]\b/i, "non superato"],
  [/non\s+(?:è\s+|sono\s+)?eseguit[oaie]\b/i, "non eseguito"],
  [/non\s+funziona(?:no)?\b/i, "non funziona"],
  [/non\s+(?:è\s+|sono\s+)?riuscit[oaie]\b/i, "non riuscito"],
  [/non\s+(?:è\s+|sono\s+)?andat[oaie]\s+a\s+buon\s+fine/i, "non andato a buon fine"],
  [/\bin\s+errore\b/i, "in errore"],
  [/\berrore\s+5\d\d\b/i, "errore 5xx"],
  [/\btest\s+ross[oi]\b/i, "test rosso"],
  [/\bsaltat[oaie]\b/i, "saltato"],
  [/(?<![\w/.-])ko(?![\w/.-])/i, "KO"],
  [/(?<![\w/.-])n\.a\.?(?![\w/-])/i, "n.a."],
  [/(?<![\w/.-])n\/a(?![\w/.-])/i, "N/A"],
  [/❌/u, "❌"],
];
const DA_VERIFICARE_ESITO = /^[\s\p{P}]*da\s+verificare\b/iu;
// Eccezioni strette (la garanzia vera la dà il controllore che rilancia le prove): un esito negativo è ammesso solo se
// la STESSA frase dice che è il rifiuto di un controllo («rifiutato con 4xx», «risposta 4xx», «fallisce con 4xx»)
// o che riguarda il codice di prima (HEAD~N, codice di prima, senza la patch, su commit <hash>).
// Non bastano HEAD da solo, «prima di», un 4xx qualsiasi (giro 404, PR #453) o «rifiutato da Apple».
const CODICE_4XX = String.raw`(?:(?:codice|errore|status|http)\s+)?4\d\d\b`;
const ESITO_DI_CONTROLLO_CHE_RIFIUTA = new RegExp(
  String.raw`rifiutat[oaie]\s+con\s+` + CODICE_4XX
  + String.raw`|\b(?:risponde|rispondono|risposta|risposto)\s+(?:con\s+)?` + CODICE_4XX
  + String.raw`|\b(?:fallisce|fallit[oaie]|non\s+passa)\s+con\s+` + CODICE_4XX
  + String.raw`|\bHEAD~\d+\b|codice\s+di\s+prima|senza\s+(?:la\s+)?patch|\bcommit\s+[0-9a-f]{6,40}\b`,
  "i",
);
function sentences(text: string): string[] { return text.split(/[;!?]|\.(?=\s|$)/).map((x) => x.trim()).filter(Boolean); }

// «Verificabile» è largo: il controllore rilancia le prove, qui basta che ci sia qualcosa da rilanciare o da guardare.
const PROVA_VERIFICABILE: RegExp[] = [
  /`[^`\n]+`/,                                               // comando tra backtick
  /(?:^|[\s(\["'=:])(?:~|\.{1,2})?\/[\w.~-]/,                // percorso assoluto, ~/ o ./
  /\b[\w.-]+\/[\w.@%+-]+/,                                   // percorso relativo (docs/x.md, tests/x.py, 26/26)
  /\b[\w-]+\.[A-Za-z][A-Za-z0-9]{0,5}\b/,                    // nome di file con estensione
  /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/i,                      // hash esadecimale
  /https?:\/\/[^\s]+/i,                                      // URL
  /\b[A-Za-z]{1,3}\d+\s*[-–]\s*[A-Za-z]{0,3}\d+\b/,          // intervallo C9-C12
];
function haNumeroVerificabile(testo: string): boolean {
  const t = testo.replace(/\b[A-Z]{2,}-\d+\b/g, " ");   // AGE-123 da solo non è una misura
  return /\b\d+(?:[.,]\d+)*\s*[\p{L}%]/u.test(t)        // un numero seguito da una parola (14 riunioni, 12 MB, 0.4.8 per)
    || /\b[1-5]\d\d\b/.test(t)                           // codice HTTP
    || /\bv?\d+\.\d+(?:\.\d+)*\b/.test(t);               // versione 0.4.8
}

function closingProofLines(commentBody: string | null | undefined): Map<number, string> {
  const proofs = new Map<number, string>();
  for (const line of (commentBody ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const m = /^\s*(?:[-*>]\s*)?\**PROVA\s+(\d+)\**\s*[:.\-–]\s*(.*?)\s*$/i.exec(line);
    if (m && !proofs.has(Number(m[1]))) proofs.set(Number(m[1]), m[2]!.trim());
  }
  return proofs;
}

/** Numeri di PROVA scritti più di una volta nel commento. */
export function duplicateClosingProofs(commentBody: string | null | undefined): number[] {
  const seen = new Set<number>();
  const dup = new Set<number>();
  for (const line of (commentBody ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const m = /^\s*(?:[-*>]\s*)?\**PROVA\s+(\d+)\**\s*[:.\-–]\s*(.*?)\s*$/i.exec(line);
    if (!m) continue;
    const n = Number(m[1]);
    if (seen.has(n)) dup.add(n); else seen.add(n);
  }
  return [...dup];
}

export function badClosingProofs(commentBody: string | null | undefined): Array<{ n: number; motivo: string }> {
  const out: Array<{ n: number; motivo: string }> = [];
  for (const [n, proof] of [...closingProofLines(commentBody).entries()].sort((a, b) => a[0] - b[0])) {
    let negativa: string | null = DA_VERIFICARE_ESITO.test(proof) ? "da verificare" : null;
    if (!negativa) {
      for (const sentence of sentences(proof)) {
        // «0 falliti», «nessun test fallito» sono esiti buoni
        const pulita = sentence.replace(/\b0\s+(?:test\s+)?(?:fallit[oaie]|saltat[oaie])/gi, " ").replace(/\bnessun[oa]?\s+(?:\w+\s+)?(?:fallit[oaie]|saltat[oaie])/gi, " ").replace(/\b0\s+(?:test\s+)?fail\w*/gi, " ");
        const hit = PROVA_NEGATIVA.find(([re]) => re.test(pulita));
        if (hit && !ESITO_DI_CONTROLLO_CHE_RIFIUTA.test(sentence)) { negativa = hit[1]; break; }
      }
    }
    if (negativa) {
      out.push({ n, motivo: `contiene «${negativa}»: una prova che ammette di non aver passato il controllo non chiude il task (è ammesso solo se la stessa frase dice «rifiutato con 4xx», «risposta 4xx», «fallisce con 4xx» oppure fallisce su HEAD~N, sul codice di prima, senza la patch o su commit <hash>)` });
      continue;
    }
    if (!PROVA_VERIFICABILE.some((re) => re.test(proof)) && !haNumeroVerificabile(proof)) {
      out.push({ n, motivo: "non contiene niente di verificabile: serve un comando tra backtick, un percorso o nome di file, un hash, un URL, un intervallo (C9-C12) o un numero seguito da una parola (14 riunioni, 26/26, 200)" });
    }
  }
  return out;
}

export function missingClosingProofs(verificaText: string | null | undefined, commentBody: string | null | undefined): number[] {
  const proofs = closingProofLines(commentBody);
  return closingProofGroups(verificaText)
    .filter((group) => !group.some((n) => {
      const proof = proofs.get(n);
      return proof && proof.length >= 20 && !PLACEHOLDER_RE.test(proof);
    }))
    .map((group) => group[0]!);
}

/** Annullare un task regolato da agente richiede nel commento «Annullato perché: <motivo di almeno 30 caratteri>». */
export function assertCancelReason(issue: { originKind?: string | null; status: string }, commentBody: string | null | undefined) {
  if (!isRegulated(issue.originKind) || issue.status === "cancelled") return;
  const m = /Annullato\s+perch[éèe]\s*:\s*([\s\S]*)/i.exec(commentBody ?? "");
  if (!m) {
    throw unprocessable(
      "Annullamento rifiutato: nel commento scrivi «Annullato perché: <motivo>» (almeno 30 caratteri). Chi aspetta questo task deve sapere perché il lavoro non è stato fatto.",
      { code: "annullamento_senza_motivo" },
    );
  }
  if (m[1]!.trim().length < 30) {
    throw unprocessable("Annullamento rifiutato: il motivo dopo «Annullato perché:» deve avere almeno 30 caratteri.", { code: "annullamento_motivo_corto" });
  }
}

export function assertClosingProofs(issue: { description: string | null; originKind?: string | null; status: string; createdAt?: Date | string }, commentBody: string | null | undefined) {
  if (!isRegulated(issue.originKind) || issue.status === "done") return;
  const parsed = parseVerifica(issue.description);
  const strutturata = haCondizioni(parsed);
  if (!strutturata && (!issue.createdAt || isNewTask(issue.createdAt))) {
    throw unprocessable("Chiusura rifiutata: il task nuovo non ha una sezione «## Verifica» con condizioni.", { code: "verifica_mancante_per_done" });
  }
  const dup = duplicateClosingProofs(commentBody);
  if (dup.length > 0) {
    throw unprocessable(
      "Chiusura rifiutata: le righe PROVA " + dup.join(", ") + " compaiono più di una volta con lo stesso numero. Una riga per condizione, numerate 1..N.",
      { code: "prove_duplicate", duplicate: dup },
    );
  }
  // Nei task storici senza Verifica non esiste un numero di condizioni strutturato. Le PROVA devono
  // coprire le condizioni della richiesta; il server impone almeno una riga e una sequenza 1..N senza buchi.
  const proofs = closingProofLines(commentBody);
  const missing = strutturata ? missingClosingProofs(parsed.text, commentBody) : [];
  if (!strutturata) {
    if (proofs.size === 0) missing.push(1);
    let next = 1;
    for (const n of [...proofs.keys()].sort((a, b) => a - b)) {
      if (n !== next) { missing.push(next); break; }
      const proof = proofs.get(n)!;
      if (proof.length < 20 || PLACEHOLDER_RE.test(proof)) missing.push(n);
      next += 1;
    }
  }
  if (missing.length > 0) {
    throw unprocessable(
      "Chiusura rifiutata: il commento di chiusura deve riportare la prova di ogni condizione obbligatoria della richiesta o della verifica, o di almeno un'alternativa per gruppo, una riga per prova "
        + "nel formato «PROVA <n>: <comando, file, URL o numero che la dimostra>». Mancano o sono vuote le prove: "
        + missing.join(", ") + ". Condizioni:\n"
        + (strutturata ? verificaItems(parsed.text).map((item, i) => `${i + 1}. ${item}`).join("\n") : "le condizioni della richiesta originale (task storico senza sezione Verifica)")
        + "\nSe una condizione non è soddisfatta il task non si chiude: resta aperto o va in blocked con «Fermo perché:».",
      { code: "prove_di_chiusura_mancanti", missing },
    );
  }
  const allBad = badClosingProofs(commentBody);
  const badNumbers = new Set(allBad.map((item) => item.n));
  const groups = closingProofGroups(parsed.text);
  const bad = allBad.filter(({ n }) => {
    const group = groups.find((candidate) => candidate.includes(n));
    if (!group || group.length === 1) return true;
    return !group.some((alternative) => {
      const proof = proofs.get(alternative);
      return proof && proof.length >= 20 && !PLACEHOLDER_RE.test(proof) && !badNumbers.has(alternative);
    });
  });
  if (bad.length > 0) {
    throw unprocessable(
      "Chiusura rifiutata (chiusura vera): " + bad.map((b) => `PROVA ${b.n} ${b.motivo}`).join("; ")
        + ". La chiusura vuole prove di condizioni soddisfatte e verificabili da un altro: una condizione non soddisfatta "
        + "lascia il task aperto o in blocked con «Fermo perché:». Una prova che dice «fallisce sul codice di prima» è ammessa.",
      { code: "prove_di_chiusura_non_valide", prove: bad },
    );
  }
}
