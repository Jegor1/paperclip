// Verifica dei task (AGE-5163, regola di Jegor del 25/11/2026).
//
// Ogni task ha la sua verifica ("quando si può considerare fatto"). Il testo che vale è quello canonico in
// verifica.issue_verifiche (AGE-6934), scritto solo dalla connessione paperclip_crea_task: alla creazione del task
// oppure con una richiesta motivata approvata da un agente il cui modello è di un vendor diverso da quello di chi
// chiede (o da Jegor, board). La sezione «## Verifica» della descrizione resta come vista compatibile: il server
// rifiuta ogni scrittura della descrizione che la fa divergere dal canonico, da qualsiasi via (PATCH, API, MCP).
// Le richieste sono righe di `approvals` (tipo «verification_change») collegate al task con `issue_approvals`;
// decisione, canonico, descrizione e storico stanno nella stessa transazione di crea-task.
import { createHash } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { agents, approvals, issueApprovals, issueVerifiche, issues, type Db } from "@paperclipai/db";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { dichiaraAttore, requireCreaTaskDb, verificaCanonica } from "./verifica-crea-task.js";

export const VERIFICATION_APPROVAL_TYPE = "verification_change";
export const VERIFICA_HEADING = "## Verifica";

/** I task creati da questo momento in poi non possono essere lavorati senza verifica. I precedenti sì (fino alla chiusura). */
export const VERIFICA_OBBLIGATORIA_DAL = new Date(process.env.PAPERCLIP_VERIFICA_DAL ?? "2026-11-26T00:00:00.000Z");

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
  /** testo canonico (verifica.issue_verifiche), null se il task non ha una Verifica */
  verifica: string | null;
  status: string;
  createdAt: Date | string;
  originKind?: string | null;
  identifier?: string | null;
};

function isRegulated(originKind: string | null | undefined): boolean {
  return REGULATED_ORIGINS.has(originKind ?? "manual");
}

function isNewTask(createdAt: Date | string): boolean {
  return new Date(createdAt).getTime() >= VERIFICA_OBBLIGATORIA_DAL.getTime();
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

const COME_CAMBIARLA =
  "Se va davvero cambiata (o scritta su un task che non ce l'ha): richiesta motivata, approvata da un agente di un vendor diverso dal tuo "
  + "(pc.chiedi_modifica_verifica(task, proposta, motivo, approvatore) oppure POST /api/issues/<id>/verifica/richieste).";

/** Testo canonico da scrivere alla creazione: c'è una sola sezione e non è vuota. */
export function verificaDaScrivereAllaCreazione(description: string | null | undefined): string | null {
  const parsed = parseVerifica(description);
  return parsed.count === 1 && parsed.text ? parsed.text : null;
}

/**
 * Il task va inserito dalla connessione crea-task: la descrizione ha almeno una sezione «## Verifica». È più largo di
 * quello che il trigger di nascita scrive davvero (salta le sezioni vuote): meglio crea-task di troppo che un 42501.
 */
export function nasceConVerifica(description: string | null | undefined): boolean {
  return parseVerifica(description).count > 0;
}

/** Una Verifica senza condizioni (vuota, solo testo libero) non dice quando il task è fatto: per chiudere vale come assente. */
function haVerificaChiudibile(verifica: string | null): boolean {
  return verifica !== null && verificaItems(verifica).length > 0;
}

/**
 * Aggiornamento di un task esistente (AGE-6934):
 *  - con una Verifica canonica, la descrizione deve riportarla identica: né testo diverso, né cancellazione, né duplicati;
 *  - senza Verifica canonica non la si scrive dalla descrizione (prima scrittura diretta): serve una richiesta approvata;
 *  - `done` solo con una Verifica canonica che abbia almeno una condizione.
 */
export function assertVerificaOnUpdate(existing: IssueLike, patch: { description?: string | null; status?: string }) {
  const regulated = isRegulated(existing.originKind);
  if (patch.description !== undefined) {
    const after = parseVerifica(patch.description);
    if (existing.verifica !== null) {
      if (after.count !== 1 || after.text !== existing.verifica) {
        throw unprocessable(
          "Modifica rifiutata: la verifica del task è immutabile (regola di Jegor, AGE-5163). Non si cambia né via descrizione, né via documenti, né via API. "
            + COME_CAMBIARLA,
          { code: "verifica_immutabile" },
        );
      }
    } else {
      const before = parseVerifica(existing.description);
      if (after.count !== before.count || after.text !== before.text) {
        throw unprocessable(
          before.count === 0
            ? "Modifica rifiutata: la verifica non si scrive direttamente nella descrizione (AGE-6934). " + COME_CAMBIARLA
            : "Modifica rifiutata: la sezione «## Verifica» della descrizione non si cambia (AGE-6934). " + COME_CAMBIARLA,
          { code: before.count === 0 ? "verifica_prima_scrittura_diretta" : "verifica_immutabile" },
        );
      }
    }
  }
  if (patch.status === "done" && existing.status !== "done" && regulated && !haVerificaChiudibile(existing.verifica)) {
    throw unprocessable(
      "Chiusura rifiutata: il task non ha la verifica, quindi non si può dire quando è fatto (regola di Jegor, AGE-5163). "
        + "Prima la verifica (richiesta approvata da un agente di un vendor diverso, o da Jegor), "
        + "poi nel commento la prova di ogni condizione e solo dopo la chiusura.\n" + VERIFICA_HOWTO,
      { code: "verifica_mancante_per_done" },
    );
  }
}

/** Un task nuovo (creato dopo l'entrata in vigore) arrivato senza verifica non si lavora finché non ne ha una. */
export function assertVerificaBeforeWork(existing: IssueLike) {
  if (!isRegulated(existing.originKind) || !isNewTask(existing.createdAt)) return;
  if (existing.verifica !== null) return;
  throw unprocessable(
    `${existing.identifier ?? "Il task"} è arrivato senza verifica (richiesta di Jegor o routine): prima di lavorarlo chiedi la verifica, `
      + "con condizioni controllabili da un altro e ricavate da ciò che è stato chiesto. " + COME_CAMBIARLA + "\n"
      + VERIFICA_HOWTO,
    { code: "verifica_da_completare" },
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Richieste di modifica e approvazione

export type VerificationChangePayload = {
  issueId: string;
  issueIdentifier: string | null;
  /** null: il task non aveva una Verifica, la richiesta è la prima scrittura */
  attuale: string | null;
  attualeHash: string | null;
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

export type VerificationActor = { agentId?: string | null; userId?: string | null };

type ServiceIssue = { id: string; companyId: string; identifier: string | null; description: string | null };

export function issueVerificationService(db: Db) {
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

    async state(issue: ServiceIssue, viewerAgentId: string | null) {
      const testo = await verificaCanonica(db, issue.id);
      const viewer = viewerAgentId ? await agentRow(viewerAgentId) : null;
      const viewerVendors = viewer ? vendorsOfAgent(viewer) : null;
      return {
        verifica: { presente: testo !== null, testo, hash: testo ? verificaHash(testo) : null },
        richieste: (await requestsFor(issue.id)).map((a) => ({ id: a.id, stato: a.status, creataIl: a.createdAt, ...(a.payload as object) })),
        ...(viewerVendors
          ? { tuoiVendor: viewerVendors, approvatoriIdonei: await eligibleApprovers(issue.companyId, viewerVendors, viewerAgentId) }
          : {}),
      };
    },

    async requestChange(input: {
      issue: ServiceIssue;
      actor: VerificationActor;
      proposta: string;
      motivo: string;
      approvatoreAgentId?: string | null;
    }) {
      const { issue, actor } = input;
      // senza Verifica canonica la richiesta è la prima scrittura: passa anche lei dall'approvazione (AGE-6934)
      const attuale = await verificaCanonica(db, issue.id);
      const proposta = normalizeVerificaText(input.proposta ?? "");
      const motivo = (input.motivo ?? "").trim();
      const problem = validateVerificaText(proposta);
      if (problem) throw unprocessable(`Proposta non valida: ${problem}.`, { code: "verifica_non_valida" });
      if (proposta === attuale) throw unprocessable("La proposta è identica alla verifica attuale.", { code: "verifica_uguale" });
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
        attuale,
        attualeHash: attuale === null ? null : verificaHash(attuale),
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

    async decide(input: {
      issue: ServiceIssue;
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
      const now = new Date();
      const decisione: NonNullable<VerificationChangePayload["decisione"]> = {
        esito: approve ? "approvata" : "respinta",
        motivazione,
        approvatore: approver,
        alle: now.toISOString(),
      };
      const chiusura = {
        status: approve ? "approved" : "rejected",
        payload: { ...payload, decisione } as unknown as Record<string, unknown>,
        decisionNote: motivazione,
        decidedByUserId: approver.board ? (approver.userId ?? "board") : null,
        decidedAt: now,
        updatedAt: now,
      };
      const soloSeInAttesa = and(eq(approvals.id, request.id), inArray(approvals.status, ["pending"]));

      if (!approve) {
        const closed = await db.update(approvals).set(chiusura).where(soloSeInAttesa).returning().then((rows) => rows[0] ?? null);
        if (!closed) throw conflict("La richiesta è stata decisa nel frattempo.", { code: "richiesta_chiusa" });
        return { approval: closed, payload: { ...payload, decisione }, requesterAgentId: request.requestedByAgentId };
      }

      // Approvata: decisione, Verifica canonica, descrizione e storico in una transazione di crea-task (AGE-6934).
      // Il vincolo del vendor è già controllato sopra; il trigger del DB ricontrolla approvazione, task e proposta.
      const closed = await requireCreaTaskDb().transaction(async (tx) => {
        await dichiaraAttore(tx, actor);
        const row = await tx.update(approvals).set(chiusura).where(soloSeInAttesa).returning().then((rows) => rows[0] ?? null);
        if (!row) throw conflict("La richiesta è stata decisa nel frattempo.", { code: "richiesta_chiusa" });
        const [task] = await tx
          .select({ description: issues.description })
          .from(issues)
          .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
          .for("update");
        if (!task) throw notFound("Task non trovato");
        const [canonico] = await tx
          .select({ testo: issueVerifiche.testo })
          .from(issueVerifiche)
          .where(eq(issueVerifiche.issueId, issue.id))
          .for("update");
        const attuale = canonico?.testo ?? null;
        if ((attuale === null ? null : verificaHash(attuale)) !== (payload.attualeHash ?? null)) {
          throw conflict("La verifica del task non è più quella su cui si basava la richiesta: va rifatta.", { code: "verifica_cambiata" });
        }
        const modifica = {
          testo: payload.proposta,
          origine: "modifica-approvata" as const,
          approvazioneId: request.id,
          motivo: payload.motivo,
          richiestaDaAgenteId: payload.richiedente.agentId,
          richiestaDaUtenteId: payload.richiedente.userId,
        };
        if (canonico) {
          await tx.update(issueVerifiche).set(modifica).where(eq(issueVerifiche.issueId, issue.id));
        } else {
          await tx.insert(issueVerifiche).values({
            issueId: issue.id,
            companyId: issue.companyId,
            scrittaPerAgenteId: payload.richiedente.agentId,
            scrittaPerUtenteId: payload.richiedente.userId,
            ...modifica,
          });
        }
        await tx
          .update(issues)
          .set({ description: replaceVerificaSection(task.description, payload.proposta), updatedAt: now })
          .where(eq(issues.id, issue.id));
        return row;
      });
      return { approval: closed, payload: { ...payload, decisione }, requesterAgentId: request.requestedByAgentId };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Prova di chiusura: per chiudere (done) il commento di chiusura riporta la prova di OGNI condizione.
// Scelta (AGE-5163, dopo AGE-5161 chiuso il 25/11 senza che nessuna condizione fosse soddisfatta): il server non può
// giudicare se la prova è vera, ma può impedire una chiusura senza prove dichiarate. Formato fisso, una riga per condizione:
//   PROVA 1: <comando, file, URL o numero che la dimostra>
// Servono tante righe PROVA quante sono le condizioni (numerate 1..N) e ognuna con almeno 20 caratteri di prova.
// Jegor (board) chiude senza questo vincolo.

export function verificaItems(text: string | null | undefined): string[] {
  return normalizeVerificaText(text ?? "")
    .split("\n")
    .map((line) => /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/.exec(line)?.[1] ?? null)
    .filter((item): item is string => item !== null);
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
    const m = /^\s*(?:[-*>]\s*)?\**PROVA\s+(\d+)\**\s*[:.\-–]\s*(.*\S)\s*$/i.exec(line);
    if (m && !proofs.has(Number(m[1]))) proofs.set(Number(m[1]), m[2]!.trim());
  }
  return proofs;
}

/** Numeri di PROVA scritti più di una volta nel commento. */
export function duplicateClosingProofs(commentBody: string | null | undefined): number[] {
  const seen = new Set<number>();
  const dup = new Set<number>();
  for (const line of (commentBody ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const m = /^\s*(?:[-*>]\s*)?\**PROVA\s+(\d+)\**\s*[:.\-–]\s*(.*\S)\s*$/i.exec(line);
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
  const n = verificaItems(verificaText).length;
  const proofs = closingProofLines(commentBody);
  const missing: number[] = [];
  for (let i = 1; i <= n; i += 1) {
    const proof = proofs.get(i);
    if (!proof || proof.length < 20 || PLACEHOLDER_RE.test(proof)) missing.push(i);
  }
  return missing;
}

/** Annullare un task regolato da agente richiede nel commento «Annullato perché: <motivo di almeno 30 caratteri>». */
export function assertCancelReason(issue: { originKind?: string | null; status: string }, commentBody: string | null | undefined) {
  if (!isRegulated(issue.originKind) || issue.status === "cancelled") return;
  const m = /Annullato\s+perch[éèe]\s*:\s*([\s\S]*)/i.exec(commentBody ?? "");
  if (!m) {
    throw unprocessable(
      "Annullamento rifiutato: nel commento scrivi «Annullato perché: <motivo>» (almeno 30 caratteri). Chi aspetta questo task deve sapere perché il blocco resta.",
      { code: "annullamento_senza_motivo" },
    );
  }
  if (m[1]!.trim().length < 30) {
    throw unprocessable("Annullamento rifiutato: il motivo dopo «Annullato perché:» deve avere almeno 30 caratteri.", { code: "annullamento_motivo_corto" });
  }
}

/** Le prove si contano sulla Verifica canonica (`verifica`), non sulla descrizione (AGE-6934). */
export function assertClosingProofs(issue: { verifica: string | null; originKind?: string | null; status: string }, commentBody: string | null | undefined) {
  if (!isRegulated(issue.originKind) || issue.status === "done") return;
  if (!haVerificaChiudibile(issue.verifica)) return; // lo segnala assertVerificaOnUpdate
  const dup = duplicateClosingProofs(commentBody);
  if (dup.length > 0) {
    throw unprocessable(
      "Chiusura rifiutata: le righe PROVA " + dup.join(", ") + " compaiono più di una volta con lo stesso numero. Una riga per condizione, numerate 1..N.",
      { code: "prove_duplicate", duplicate: dup },
    );
  }
  const missing = missingClosingProofs(issue.verifica, commentBody);
  if (missing.length > 0) {
    throw unprocessable(
      "Chiusura rifiutata: il commento di chiusura deve riportare la prova di ogni condizione della verifica, una riga per condizione "
        + "nel formato «PROVA <n>: <comando, file, URL o numero che la dimostra>». Mancano o sono vuote le prove: "
        + missing.join(", ") + ". Condizioni:\n"
        + verificaItems(issue.verifica).map((item, i) => `${i + 1}. ${item}`).join("\n")
        + "\nSe una condizione non è soddisfatta il task non si chiude: resta aperto o va in blocked con «Fermo perché:».",
      { code: "prove_di_chiusura_mancanti", missing },
    );
  }
  const bad = badClosingProofs(commentBody);
  if (bad.length > 0) {
    throw unprocessable(
      "Chiusura rifiutata (chiusura vera): " + bad.map((b) => `PROVA ${b.n} ${b.motivo}`).join("; ")
        + ". La chiusura vuole prove di condizioni soddisfatte e verificabili da un altro: una condizione non soddisfatta "
        + "lascia il task aperto o in blocked con «Fermo perché:». Una prova che dice «fallisce sul codice di prima» è ammessa.",
      { code: "prove_di_chiusura_non_valide", prove: bad },
    );
  }
}
