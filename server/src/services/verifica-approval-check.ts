// Controllo delle scritture dentro il demone crea-task (AGE-12202). Il socket non autentica chi chiama, quindi il
// demone non si fida della richiesta: una modifica passa solo se nel DB c'è una richiesta `verification_change`
// approvata, legata a quel task, con quel testo come proposta, partita dalla Verifica attuale e decisa dalla board o
// da un agente di vendor diverso dal richiedente.
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { VERIFICATION_APPROVAL_TYPE, normalizeVerificaText } from "./issue-verification.js";

function rowsOf(result: unknown): Array<Record<string, any>> {
  if (Array.isArray(result)) return result as Array<Record<string, any>>;
  return ((result as { rows?: unknown[] } | null)?.rows ?? []) as Array<Record<string, any>>;
}

function vendorsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase()) : [];
}

export function approvedByEntitled(payload: any): boolean {
  const decision = payload?.decisione;
  if (!decision || decision.esito !== "approvata") return false;
  const approver = decision.approvatore ?? {};
  if (approver.board === true) return true;
  if (!approver.agentId) return false;
  const mine = vendorsOf(approver.vendor);
  if (mine.length === 0) return false;
  // Richiesta di una persona: non ha vendor, decide qualunque agente (stessa regola di decide()).
  if (!payload?.richiedente?.agentId) return true;
  if (payload.richiedente.agentId === approver.agentId) return false;
  const theirs = vendorsOf(payload.richiedente.vendor);
  return theirs.length > 0 && !mine.some((v) => theirs.includes(v));
}

/** Lancia un errore se la richiesta `approvalId` non autorizza a portare la Verifica di `issueId` a `testo`. */
export async function assertApprovedChange(db: Db, input: { issueId: string; testo: string; approvalId: string }) {
  const refuse = (why: string) => new Error(`Scrittura della Verifica rifiutata: ${why}.`);
  const current = rowsOf(await db.execute(sql`
    select testo, company_id from verifica.issue_verifiche where issue_id = ${input.issueId}`))[0];
  if (!current) throw refuse("il task non ha una Verifica");
  const approval = rowsOf(await db.execute(sql`
    select a.company_id, a.type, a.status, a.payload from public.approvals a
    join public.issue_approvals ia on ia.approval_id = a.id
    where a.id = ${input.approvalId} and ia.issue_id = ${input.issueId}`))[0];
  if (!approval) throw refuse("richiesta inesistente o di un altro task");
  if (approval.type !== VERIFICATION_APPROVAL_TYPE) throw refuse("la richiesta non è una modifica di Verifica");
  if (approval.status !== "approved") throw refuse("la richiesta non è approvata");
  if (String(approval.company_id) !== String(current.company_id)) throw refuse("la richiesta è di un'altra azienda");
  const payload = (typeof approval.payload === "string" ? JSON.parse(approval.payload) : approval.payload) ?? {};
  if (payload.issueId !== input.issueId) throw refuse("la richiesta riguarda un altro task");
  if (typeof payload.proposta !== "string" || normalizeVerificaText(payload.proposta) !== normalizeVerificaText(input.testo)) {
    throw refuse("il testo non è quello approvato");
  }
  if (typeof payload.attuale !== "string" || normalizeVerificaText(payload.attuale) !== normalizeVerificaText(String(current.testo))) {
    throw refuse("la richiesta non parte dalla Verifica attuale (già applicata o superata)");
  }
  if (!approvedByEntitled(payload)) throw refuse("chi l'ha approvata non ne ha titolo");
}
