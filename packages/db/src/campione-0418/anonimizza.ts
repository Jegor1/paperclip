// Anonimizzazione in memoria del campione 0418.
// - Testi: ogni lettera e cifra è sostituita da un carattere della stessa classe (maiuscola, minuscola,
//   cifra) scelto con HMAC; spazi, punteggiatura e segni Markdown restano. Le righe «## Verifica» restano
//   identiche, così sezioni, recinti di codice, titoli e lunghezze sono gli stessi dell'originale.
// - ID: ogni UUID diventa un UUID derivato con HMAC; attori non UUID diventano «anon-<hash>».
// La chiave è casuale per ogni esecuzione e non lascia mai la memoria: il campione non è reversibile.
import { createHmac, randomBytes } from "node:crypto";
import {
  ISSUE_ORIGIN_KINDS,
  ISSUE_PRIORITIES,
  ISSUE_REVIEW_POLICIES,
  ISSUE_STATUSES,
  ISSUE_SURFACE_VISIBILITIES,
  ISSUE_WORK_MODES,
} from "@paperclipai/shared";
import { isVerificaHeading } from "./verifica.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const UPPER = LOWER.toUpperCase();
const DIGITS = "0123456789";

/**
 * Chiavi i cui valori possono restare in chiaro, ma solo se il valore è in CODICI_TECNICI (elenco chiuso).
 * Qualsiasi altro valore sotto queste chiavi (es. testo libero in `unblockDescriptor.action` o `reason`)
 * viene anonimizzato come testo: nessun valore libero passa in chiaro per il solo nome della chiave.
 */
const CHIAVI_CON_VALORE_TECNICO = new Set([
  "status", "priority", "workMode", "work_mode", "visibility", "originKind", "origin_kind", "action",
  "actorType", "actor_type", "entityType", "entity_type", "source", "kind", "type", "reason", "_source",
  "reviewPolicy", "review_policy",
]);
export const CODICI_TECNICI: ReadonlySet<string> = new Set<string>([
  ...ISSUE_STATUSES,
  ...ISSUE_PRIORITIES,
  ...ISSUE_WORK_MODES,
  ...ISSUE_ORIGIN_KINDS,
  ...ISSUE_SURFACE_VISIBILITIES,
  ...ISSUE_REVIEW_POLICIES,
  // tipi di attore ed entità
  "agent", "user", "system", "board", "issue", "comment", "project", "goal", "company", "approval",
  // azioni di activity_log usate dalla migrazione 0418
  "issue.created", "issue.updated",
]);
const ATTORI_DI_SISTEMA = new Set(["system", "board", "local-board", "watchdog", "scheduler"]);

export class Anonimizzatore {
  private readonly chiave: Buffer;
  private readonly idMappati = new Map<string, string>();

  constructor(chiave: Buffer = randomBytes(32)) {
    this.chiave = chiave;
  }

  private hmac(dominio: string, valore: string): Buffer {
    return createHmac("sha256", this.chiave).update(dominio).update("\u0000").update(valore).digest();
  }

  /** UUID → UUID pseudonimo stabile nella stessa esecuzione (stesso input, stesso output). */
  id(originale: string): string;
  id(originale: string | null | undefined): string | null;
  id(originale: string | null | undefined): string | null {
    if (originale === null || originale === undefined) return null;
    const noto = this.idMappati.get(originale.toLowerCase());
    if (noto) return noto;
    const h = Buffer.from(this.hmac("id", originale.toLowerCase()).subarray(0, 16));
    h[6] = (h[6]! & 0x0f) | 0x40;
    h[8] = (h[8]! & 0x3f) | 0x80;
    const hex = h.toString("hex");
    const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    this.idMappati.set(originale.toLowerCase(), uuid);
    return uuid;
  }

  /** actor_id / *_user_id: UUID → UUID pseudonimo; attori di sistema invariati; altro → «anon-<hash>». */
  attore(originale: string): string;
  attore(originale: string | null | undefined): string | null;
  attore(originale: string | null | undefined): string | null {
    if (originale === null || originale === undefined) return null;
    if (UUID_RE.test(originale)) return this.id(originale);
    if (ATTORI_DI_SISTEMA.has(originale)) return originale;
    return `anon-${this.hmac("attore", originale).toString("hex").slice(0, 12)}`;
  }

  private parola(dominio: string, parola: string): string {
    const h = this.hmac(dominio, parola);
    let out = "";
    let i = 0;
    for (const ch of parola) {
      const b = h[i % h.length]! ^ Math.floor(i / h.length);
      i += 1;
      if (/\p{Lu}/u.test(ch)) out += UPPER[b % 26];
      else if (/\p{L}/u.test(ch)) out += LOWER[b % 26];
      else if (/\p{N}/u.test(ch)) out += DIGITS[b % 10];
      else out += ch;
    }
    return out;
  }

  /** Testo libero (titoli, descrizioni, commenti nei dettagli) con struttura Markdown preservata. */
  testo(originale: string): string;
  testo(originale: string | null | undefined): string | null;
  testo(originale: string | null | undefined): string | null {
    if (originale === null || originale === undefined) return originale ?? null;
    // split mantiene i separatori di riga originali (\r\n, \r, \n)
    const parti = originale.split(/(\r\n|\r|\n)/);
    return parti
      .map((parte, idx) => {
        if (idx % 2 === 1) return parte;
        if (isVerificaHeading(parte)) return parte;
        let riga = parte.replace(/[\p{L}\p{N}]+/gu, (w) => this.parola("testo", w));
        // Una riga qualsiasi non deve diventare per caso un'intestazione «## Verifica».
        let tentativo = 0;
        while (isVerificaHeading(riga)) {
          tentativo += 1;
          riga = parte.replace(/[\p{L}\p{N}]+/gu, (w) => this.parola(`testo-${tentativo}`, w));
        }
        return riga;
      })
      .join("");
  }

  /** Dettagli JSON di activity_log: chiavi invariate, valori anonimizzati secondo il tipo. */
  dettagli(valore: unknown, chiave: string | null = null): unknown {
    if (valore === null || valore === undefined) return valore;
    if (Array.isArray(valore)) return valore.map((v) => this.dettagli(v, chiave));
    if (typeof valore === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(valore as Record<string, unknown>)) out[k] = this.dettagli(v, k);
      return out;
    }
    if (typeof valore !== "string") return valore;
    if (UUID_RE.test(valore)) return this.id(valore);
    if (ISO_TS_RE.test(valore)) return valore;
    if (chiave && CHIAVI_CON_VALORE_TECNICO.has(chiave) && CODICI_TECNICI.has(valore)) return valore;
    if (chiave && /(user|actor)_?id$/i.test(chiave)) return this.attore(valore);
    return this.testo(valore);
  }
}

/** Lunghezza «indicativa»: classi di grandezza, per il riepilogo senza esporre testi. */
export function classeLunghezza(testo: string | null | undefined): string {
  const n = testo?.length ?? 0;
  if (n === 0) return "0";
  if (n < 200) return "<200";
  if (n < 1000) return "200-999";
  if (n < 5000) return "1000-4999";
  return ">=5000";
}
