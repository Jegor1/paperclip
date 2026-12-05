// Campione operativo per la prova della migrazione 0418 (AGE-7539).
// Selezione limitata di sette task che coprono i casi di AGE-7521, export dei soli dati minimi
// anonimizzati in memoria. Tutte le letture passano dal query builder Drizzle e dagli indici
// (issues per company e created_at; activity_log per entity_type + entity_id): niente scansioni integrali.
import { and, asc, count, desc, eq, inArray, lt, or } from "drizzle-orm";
import { activityLog } from "../schema/activity_log.js";
import { issues } from "../schema/issues.js";
import { Anonimizzatore, classeLunghezza } from "./anonimizza.js";
import { leggiVerifica, STATI_CHIUSI, type LetturaVerifica } from "./verifica.js";

export const FORMATO_CAMPIONE = "paperclip-campione-0418/v1";

export type Limiti = {
  /** righe di issues lette per pagina */
  pagina: number;
  /** tetto di issues lette in tutta la selezione */
  maxIssue: number;
  /** tetto di righe activity_log lette per pagina di candidati */
  maxAttivitaPerPagina: number;
  /** tetto di righe activity_log esportate per ogni task scelto */
  maxStoricoPerIssue: number;
};

export const LIMITI_PREDEFINITI: Limiti = {
  pagina: 200,
  maxIssue: 2000,
  maxAttivitaPerPagina: 2000,
  maxStoricoPerIssue: 500,
};

export const CASI = [
  { caso: 1, codice: "verifica_normale_aperto", criterio: "aperto, una sola sezione «## Verifica» non vuota, nessuna intestazione nei blocchi di codice, descrizione mai modificata dopo la creazione" },
  { caso: 2, codice: "due_sezioni", criterio: "aperto, almeno due sezioni «## Verifica» fuori dai blocchi di codice" },
  { caso: 3, codice: "sezione_vuota", criterio: "aperto, sezione «## Verifica» presente ma vuota" },
  { caso: 4, codice: "intestazione_in_codice", criterio: "aperto, «## Verifica» solo dentro un blocco di codice recintato, nessuna sezione reale (la migrazione deve ignorarla)" },
  { caso: 5, codice: "aperto_senza_verifica", criterio: "aperto, nessuna sezione «## Verifica» né dentro né fuori dai blocchi di codice" },
  { caso: 6, codice: "chiuso_con_verifica", criterio: "done o cancelled con sezione «## Verifica» non vuota (la migrazione non deve copiarla)" },
  { caso: 7, codice: "aperto_modificato", criterio: "aperto, una sezione «## Verifica» non vuota, almeno un issue.updated con details._previous.description dopo la creazione" },
] as const;

/** Ordine di assegnazione: prima i casi rari, così i casi comuni non consumano i candidati rari. */
const ORDINE_ASSEGNAZIONE = [4, 2, 3, 7, 6, 5, 1] as const;

// Il tipo minimo che serve: un db Drizzle o una sua transazione.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Lettore = { select: (...args: any[]) => any };

type Candidato = {
  id: string;
  status: string;
  createdAt: Date;
  lettura: LetturaVerifica;
  /** null = storico non verificabile entro i limiti */
  modifiche: number | null;
};

export class CasoNonReperibile extends Error {
  constructor(readonly diagnosi: Diagnosi) {
    super(`campione incompleto: casi non reperibili ${diagnosi.casiMancanti.join(", ")} entro i limiti dichiarati`);
  }
}

export type Diagnosi = {
  casiMancanti: number[];
  issueLette: number;
  pagine: number;
  righeAttivitaLette: number;
  pagineConStoricoTroncato: number;
  limiti: Limiti;
  motivo: string;
};

function haModificaDescrizione(details: unknown): boolean {
  if (!details || typeof details !== "object") return false;
  const prev = (details as Record<string, unknown>)._previous;
  return !!prev && typeof prev === "object" && !Array.isArray(prev)
    && Object.prototype.hasOwnProperty.call(prev, "description");
}

function compatibile(caso: number, c: Candidato): boolean {
  const aperto = !STATI_CHIUSI.has(c.status);
  const { sezioni, testo, intestazioniInCodice } = c.lettura;
  switch (caso) {
    case 1: return aperto && sezioni === 1 && !!testo && intestazioniInCodice === 0 && c.modifiche === 0;
    case 2: return aperto && sezioni >= 2;
    case 3: return aperto && sezioni >= 1 && testo === "";
    // Solo casi puri: con una sezione reale la migrazione la copierebbe e non si proverebbe che ignora il codice.
    case 4: return aperto && sezioni === 0 && intestazioniInCodice >= 1;
    case 5: return aperto && sezioni === 0 && intestazioniInCodice === 0;
    case 6: return !aperto && sezioni >= 1 && !!testo;
    case 7: return aperto && sezioni === 1 && !!testo && (c.modifiche ?? 0) > 0;
    default: return false;
  }
}

export type Selezione = {
  scelti: Map<number, Candidato>;
  issueLette: number;
  pagine: number;
  righeAttivitaLette: number;
  pagineConStoricoTroncato: number;
};

/** Sceglie i sette task leggendo al massimo `limiti.maxIssue` righe di issues, a pagine, dalle più recenti. */
export async function selezionaCasi(db: Lettore, companyId: string, limiti: Limiti = LIMITI_PREDEFINITI): Promise<Selezione> {
  const scelti = new Map<number, Candidato>();
  const presi = new Set<string>();
  let issueLette = 0;
  let pagine = 0;
  let righeAttivitaLette = 0;
  let pagineConStoricoTroncato = 0;
  let cursore: { createdAt: Date; id: string } | null = null;

  while (scelti.size < CASI.length && issueLette < limiti.maxIssue) {
    const quante = Math.min(limiti.pagina, limiti.maxIssue - issueLette);
    const filtro = cursore
      ? and(eq(issues.companyId, companyId), or(lt(issues.createdAt, cursore.createdAt),
        and(eq(issues.createdAt, cursore.createdAt), lt(issues.id, cursore.id))))
      : eq(issues.companyId, companyId);
    const righe: { id: string; status: string; description: string | null; createdAt: Date }[] = await db
      .select({ id: issues.id, status: issues.status, description: issues.description, createdAt: issues.createdAt })
      .from(issues)
      .where(filtro)
      .orderBy(desc(issues.createdAt), desc(issues.id))
      .limit(quante);
    pagine += 1;
    issueLette += righe.length;
    if (righe.length === 0) break;
    const ultima = righe[righe.length - 1]!;
    cursore = { createdAt: ultima.createdAt, id: ultima.id };

    const candidati: Candidato[] = righe.map((r) => ({
      id: r.id, status: r.status, createdAt: r.createdAt, lettura: leggiVerifica(r.description), modifiche: null,
    }));

    // Storico solo per i candidati dei casi 1 e 7, solo se mancano, con tetto esplicito.
    const servonoModifiche = !scelti.has(1) || !scelti.has(7);
    const daControllare = servonoModifiche
      ? candidati.filter((c) => !STATI_CHIUSI.has(c.status) && c.lettura.sezioni === 1 && !!c.lettura.testo
        && c.lettura.intestazioniInCodice === 0)
      : [];
    if (daControllare.length > 0) {
      const att: { entityId: string; createdAt: Date; details: unknown }[] = await db
        .select({ entityId: activityLog.entityId, createdAt: activityLog.createdAt, details: activityLog.details })
        .from(activityLog)
        .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.action, "issue.updated"),
          inArray(activityLog.entityId, daControllare.map((c) => c.id))))
        .limit(limiti.maxAttivitaPerPagina + 1);
      righeAttivitaLette += att.length;
      const troncato = att.length > limiti.maxAttivitaPerPagina;
      if (troncato) pagineConStoricoTroncato += 1;
      const perIssue = new Map<string, number>();
      for (const c of daControllare) perIssue.set(c.id, 0);
      for (const a of att.slice(0, limiti.maxAttivitaPerPagina)) {
        const c = daControllare.find((x) => x.id === a.entityId);
        if (c && a.createdAt > c.createdAt && haModificaDescrizione(a.details)) {
          perIssue.set(c.id, (perIssue.get(c.id) ?? 0) + 1);
        }
      }
      for (const c of daControllare) {
        const n = perIssue.get(c.id) ?? 0;
        // Se lo storico è troncato, «zero modifiche» non è provato: il candidato vale solo per il caso 7.
        c.modifiche = troncato && n === 0 ? null : n;
      }
    }

    for (const caso of ORDINE_ASSEGNAZIONE) {
      if (scelti.has(caso)) continue;
      const c = candidati.find((x) => !presi.has(x.id) && compatibile(caso, x));
      if (c) { scelti.set(caso, c); presi.add(c.id); }
    }
    if (righe.length < quante) break;
  }
  return { scelti, issueLette, pagine, righeAttivitaLette, pagineConStoricoTroncato };
}

type Riga = Record<string, unknown>;

export type Campione = {
  formato: typeof FORMATO_CAMPIONE;
  creato_il: string;
  journal_destinazione: string;
  limiti: Limiti;
  scansione: { issue_lette: number; pagine: number; righe_attivita_lette: number; pagine_con_storico_troncato: number };
  casi: {
    caso: number; codice: string; criterio: string; issue_id: string;
    fatti: { status: string; sezioni: number; verifica_vuota: boolean | null; intestazioni_in_codice: number;
      modifiche_descrizione: number; lunghezza_descrizione: string };
  }[];
  completezza_storico: { issue_id: string; righe_esportate: number; righe_nel_sorgente: number; modifiche_descrizione: number }[];
  tabelle: { companies: Riga[]; agents: Riga[]; issues: Riga[]; activity_log: Riga[] };
  attese_0418: AtteseMigrazione;
};

export type AtteseMigrazione = {
  issue_verifiche: number;
  revisioni: number;
  da_ricontrollare: { descrizione_modificata_dopo_creazione: number; piu_sezioni_verifica: number; verifica_vuota: number };
};

const AZIONI_STORICO = ["issue.created", "issue.updated"];

/**
 * Legge i dati minimi dei sette task scelti e li anonimizza. Si ferma con diagnosi se un caso manca
 * o se lo storico di un task supera il tetto (export non completo = niente file).
 */
export async function costruisciCampione(
  db: Lettore,
  companyId: string,
  limiti: Limiti = LIMITI_PREDEFINITI,
  anon: Anonimizzatore = new Anonimizzatore(),
  ora: Date = new Date(),
): Promise<Campione> {
  const sel = await selezionaCasi(db, companyId, limiti);
  const mancanti = CASI.map((c) => c.caso).filter((n) => !sel.scelti.has(n));
  if (mancanti.length > 0) {
    throw new CasoNonReperibile({
      casiMancanti: mancanti, issueLette: sel.issueLette, pagine: sel.pagine,
      righeAttivitaLette: sel.righeAttivitaLette, pagineConStoricoTroncato: sel.pagineConStoricoTroncato, limiti,
      motivo: "nessun task compatibile tra quelli letti entro maxIssue; alzare il limite solo con decisione del lead",
    });
  }
  // In ordine di caso: CMP-n e completezza_storico[n-1] corrispondono al caso n.
  const ids = CASI.map((def) => sel.scelti.get(def.caso)!.id);

  const righeIssue: Riga[] = await db
    .select({
      id: issues.id, companyId: issues.companyId, title: issues.title, description: issues.description,
      status: issues.status, priority: issues.priority, workMode: issues.workMode, originKind: issues.originKind,
      createdByAgentId: issues.createdByAgentId, createdByUserId: issues.createdByUserId,
      startedAt: issues.startedAt, completedAt: issues.completedAt, cancelledAt: issues.cancelledAt,
      createdAt: issues.createdAt, updatedAt: issues.updatedAt,
    })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), inArray(issues.id, ids)))
    .limit(ids.length);

  const filtroStorico = and(eq(activityLog.entityType, "issue"), inArray(activityLog.entityId, ids),
    inArray(activityLog.action, AZIONI_STORICO));
  const tetto = limiti.maxStoricoPerIssue * ids.length;
  const righeAtt: Riga[] = await db
    .select({
      id: activityLog.id, companyId: activityLog.companyId, actorType: activityLog.actorType, actorId: activityLog.actorId,
      action: activityLog.action, entityType: activityLog.entityType, entityId: activityLog.entityId,
      agentId: activityLog.agentId, details: activityLog.details, createdAt: activityLog.createdAt,
    })
    .from(activityLog)
    .where(filtroStorico)
    .orderBy(asc(activityLog.createdAt), asc(activityLog.id))
    .limit(tetto + 1);
  const conteggi: { entityId: string; n: number }[] = await db
    .select({ entityId: activityLog.entityId, n: count() })
    .from(activityLog)
    .where(filtroStorico)
    .groupBy(activityLog.entityId);

  const nelSorgente = new Map(conteggi.map((c) => [c.entityId, Number(c.n)]));
  const esportate = new Map<string, number>();
  for (const a of righeAtt) esportate.set(a.entityId as string, (esportate.get(a.entityId as string) ?? 0) + 1);
  const oltre = ids.filter((id) => (nelSorgente.get(id) ?? 0) > limiti.maxStoricoPerIssue
    || (esportate.get(id) ?? 0) !== (nelSorgente.get(id) ?? 0));
  if (righeAtt.length > tetto || oltre.length > 0) {
    throw new CasoNonReperibile({
      casiMancanti: [...sel.scelti.entries()].filter(([, c]) => oltre.includes(c.id)).map(([n]) => n),
      issueLette: sel.issueLette, pagine: sel.pagine, righeAttivitaLette: sel.righeAttivitaLette,
      pagineConStoricoTroncato: sel.pagineConStoricoTroncato, limiti,
      motivo: "storico activity_log oltre maxStoricoPerIssue o non coerente con il conteggio: export non completo",
    });
  }

  // --- anonimizzazione in memoria ---
  const companyAnon = anon.id(companyId);
  const agentiOriginali = new Set<string>();
  for (const r of righeIssue) if (r.createdByAgentId) agentiOriginali.add(r.createdByAgentId as string);
  for (const a of righeAtt) if (a.agentId) agentiOriginali.add(a.agentId as string);
  const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : (d ?? null));

  const numeroPerIssue = new Map(ids.map((id, i) => [id, i + 1]));
  const issueAnon: Riga[] = righeIssue
    .sort((a, b) => numeroPerIssue.get(a.id as string)! - numeroPerIssue.get(b.id as string)!)
    .map((r) => ({
      id: anon.id(r.id as string),
      company_id: companyAnon,
      identifier: `CMP-${numeroPerIssue.get(r.id as string)}`,
      issue_number: numeroPerIssue.get(r.id as string),
      title: anon.testo(r.title as string),
      description: anon.testo(r.description as string | null),
      status: r.status, priority: r.priority, work_mode: r.workMode, origin_kind: r.originKind,
      created_by_agent_id: anon.id(r.createdByAgentId as string | null),
      created_by_user_id: anon.attore(r.createdByUserId as string | null),
      started_at: iso(r.startedAt), completed_at: iso(r.completedAt), cancelled_at: iso(r.cancelledAt),
      created_at: iso(r.createdAt), updated_at: iso(r.updatedAt),
    }));
  const attAnon: Riga[] = righeAtt.map((a) => ({
    id: anon.id(a.id as string),
    company_id: companyAnon,
    actor_type: a.actorType,
    actor_id: anon.attore(a.actorId as string),
    action: a.action,
    entity_type: a.entityType,
    entity_id: anon.id(a.entityId as string),
    agent_id: anon.id(a.agentId as string | null),
    run_id: null,
    details: anon.dettagli(a.details),
    created_at: iso(a.createdAt),
  }));
  const agentiAnon: Riga[] = [...agentiOriginali].map((id, i) => ({
    id: anon.id(id), company_id: companyAnon, name: `Agente campione ${i + 1}`,
  }));

  const casi = CASI.map((def) => {
    const c = sel.scelti.get(def.caso)!;
    const descr = righeIssue.find((r) => r.id === c.id)?.description as string | null;
    const modifiche = righeAtt.filter((a) => a.entityId === c.id && a.action === "issue.updated"
      && (a.createdAt as Date) > c.createdAt && haModificaDescrizione(a.details)).length;
    return {
      caso: def.caso, codice: def.codice, criterio: def.criterio, issue_id: anon.id(c.id),
      fatti: {
        status: c.status, sezioni: c.lettura.sezioni,
        verifica_vuota: c.lettura.testo === null ? null : c.lettura.testo === "",
        intestazioni_in_codice: c.lettura.intestazioniInCodice,
        modifiche_descrizione: modifiche, lunghezza_descrizione: classeLunghezza(descr),
      },
    };
  });
  const completezza = ids.map((id) => ({
    issue_id: anon.id(id),
    righe_esportate: esportate.get(id) ?? 0,
    righe_nel_sorgente: nelSorgente.get(id) ?? 0,
    modifiche_descrizione: casi.find((c) => c.issue_id === anon.id(id))!.fatti.modifiche_descrizione,
  }));

  const tabelle = {
    companies: [{ id: companyAnon, name: "Azienda campione 0418", issue_prefix: "CMP", issue_counter: ids.length }],
    agents: agentiAnon,
    issues: issueAnon,
    activity_log: attAnon,
  };
  return {
    formato: FORMATO_CAMPIONE,
    creato_il: ora.toISOString(),
    journal_destinazione: "0333",
    limiti,
    scansione: {
      issue_lette: sel.issueLette, pagine: sel.pagine, righe_attivita_lette: sel.righeAttivitaLette,
      pagine_con_storico_troncato: sel.pagineConStoricoTroncato,
    },
    casi,
    completezza_storico: completezza,
    tabelle,
    attese_0418: calcolaAttese(tabelle),
  };
}

/** Quello che la 0418 deve produrre sul campione importato, ricavato con la stessa lettura della migrazione. */
export function calcolaAttese(tabelle: Campione["tabelle"]): AtteseMigrazione {
  const aperti = tabelle.issues.filter((i) => !STATI_CHIUSI.has(i.status as string));
  const conVerifica = aperti.filter((i) => leggiVerifica(i.description as string | null).testo !== null);
  const modificate = conVerifica.filter((i) => tabelle.activity_log.some((a) => a.entity_type === "issue"
    && a.entity_id === i.id && a.action === "issue.updated" && haModificaDescrizione(a.details)
    && new Date(a.created_at as string) > new Date(i.created_at as string)));
  return {
    issue_verifiche: conVerifica.length,
    revisioni: aperti.length + conVerifica.length,
    da_ricontrollare: {
      descrizione_modificata_dopo_creazione: modificate.length,
      piu_sezioni_verifica: aperti.filter((i) => leggiVerifica(i.description as string | null).sezioni > 1).length,
      verifica_vuota: conVerifica.filter((i) => leggiVerifica(i.description as string | null).testo === "").length,
    },
  };
}
