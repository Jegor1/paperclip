// Import del campione in un database isolato fermo al journal 0333, poi (a richiesta) applicazione delle
// migrazioni successive e confronto con le attese calcolate. Mai sul sorgente: rifiuta database non vuoti.
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { applyMigrationsThrough, applyPendingMigrations, inspectMigrations } from "../client.js";
import { calcolaAttese, FORMATO_CAMPIONE, type AtteseMigrazione, type Campione } from "./campione.js";

export const MIGRAZIONE_DI_PARTENZA = "0333_normal_wild_pack.sql";

/** Le sole colonne che il campione può scrivere, per tabella (lista chiusa). */
const COLONNE: Record<string, Set<string>> = {
  companies: new Set(["id", "name", "issue_prefix", "issue_counter"]),
  agents: new Set(["id", "company_id", "name"]),
  issues: new Set(["id", "company_id", "identifier", "issue_number", "title", "description", "status", "priority",
    "work_mode", "origin_kind", "created_by_agent_id", "created_by_user_id", "started_at", "completed_at",
    "cancelled_at", "created_at", "updated_at"]),
  activity_log: new Set(["id", "company_id", "actor_type", "actor_id", "action", "entity_type", "entity_id",
    "agent_id", "run_id", "details", "created_at"]),
};

export function validaCampione(c: unknown): Campione {
  const x = c as Campione;
  if (!x || x.formato !== FORMATO_CAMPIONE) throw new Error(`formato non riconosciuto (atteso ${FORMATO_CAMPIONE})`);
  if (x.journal_destinazione !== "0333") throw new Error("il campione è pensato per un DB fermo al journal 0333");
  for (const t of ["companies", "agents", "issues", "activity_log"] as const) {
    if (!Array.isArray(x.tabelle?.[t])) throw new Error(`tabella ${t} assente nel campione`);
  }
  return x;
}

export type EsitoImport = {
  migrazioni_iniziali: number;
  ultima_iniziale: string;
  righe_importate: Record<string, number>;
  migrazioni_successive?: string[];
  conteggi_dopo?: AtteseMigrazione;
  attese: AtteseMigrazione;
  coerente?: boolean;
};

export async function importaCampione(
  url: string,
  campione: Campione,
  opzioni: { applicaSuccessive: boolean },
): Promise<EsitoImport> {
  const iniziali = await applyMigrationsThrough(url, MIGRAZIONE_DI_PARTENZA);
  const client = postgres(url, { max: 1, onnotice: () => {} });
  const db = drizzle(client);
  const t = campione.tabelle;
  try {
    await db.transaction(async (tx) => {
      // Colonne esplicite: lo schema Drizzle del ramo può avere colonne nate dopo la 0333.
      for (const [tabella, righe] of Object.entries(t)) {
        for (const riga of righe) {
          const colonne = Object.keys(riga).filter((k) => COLONNE[tabella]!.has(k));
          const valori = colonne.map((k) => (k === "details" && riga[k] !== null ? sql`${JSON.stringify(riga[k])}::jsonb` : sql`${riga[k]}`));
          await tx.execute(sql`insert into ${sql.identifier(tabella)} (${sql.join(colonne.map((k) => sql.identifier(k)), sql`, `)}) values (${sql.join(valori, sql`, `)})`);
        }
      }
    });
  } finally {
    await client.end({ timeout: 1 });
  }

  const esito: EsitoImport = {
    migrazioni_iniziali: iniziali.length,
    ultima_iniziale: iniziali[iniziali.length - 1]!,
    righe_importate: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.length])),
    attese: calcolaAttese(t),
  };
  if (!opzioni.applicaSuccessive) return esito;

  const prima = await inspectMigrations(url);
  esito.migrazioni_successive = prima.status === "upToDate" ? [] : prima.pendingMigrations;
  await applyPendingMigrations(url);
  esito.conteggi_dopo = await contaVerifica(url);
  esito.coerente = JSON.stringify(esito.conteggi_dopo) === JSON.stringify(esito.attese);
  return esito;
}

/** Conteggi delle tre tabelle della Verifica sul DB isolato (non sul sorgente). */
export async function contaVerifica(url: string): Promise<AtteseMigrazione> {
  const client = postgres(url, { max: 1, onnotice: () => {} });
  const db = drizzle(client);
  try {
    const n = async (q: ReturnType<typeof sql>) => Number(((await db.execute(q)) as unknown as { n: number }[])[0]!.n);
    return {
      issue_verifiche: await n(sql`select count(*)::int as n from verifica.issue_verifiche`),
      revisioni: await n(sql`select count(*)::int as n from verifica.revisioni`),
      da_ricontrollare: {
        descrizione_modificata_dopo_creazione: await n(sql`select count(*)::int as n from verifica.da_ricontrollare where motivo = 'descrizione_modificata_dopo_creazione'`),
        piu_sezioni_verifica: await n(sql`select count(*)::int as n from verifica.da_ricontrollare where motivo = 'piu_sezioni_verifica'`),
        verifica_vuota: await n(sql`select count(*)::int as n from verifica.da_ricontrollare where motivo = 'verifica_vuota'`),
      },
    };
  } finally {
    await client.end({ timeout: 1 });
  }
}
