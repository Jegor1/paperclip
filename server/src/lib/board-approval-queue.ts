import { sql, type SQL } from "drizzle-orm";
import { approvals } from "@paperclipai/db";
import { OPEN_VERIFICATION_CHANGE_STATUSES, VERIFICATION_CHANGE_APPROVAL_TYPE } from "@paperclipai/shared";

// Coda del board (AGE-6372): esclude le richieste di modifica della Verifica ancora aperte e
// indirizzate a un agente approvatore. Stesso criterio di isAgentAddressedVerificationChange.
export function boardApprovalQueueCondition(): SQL<boolean> {
  return sql<boolean>`not (
    ${approvals.type} = ${VERIFICATION_CHANGE_APPROVAL_TYPE}
    and ${approvals.status} in (${sql.join(OPEN_VERIFICATION_CHANGE_STATUSES.map((status) => sql`${status}`), sql`, `)})
    and coalesce(jsonb_typeof(${approvals.payload} -> 'approvatoreIndicato'), 'null') = 'object'
  )`;
}

/** Condizione di lettura della lista approvals: gli agenti vedono le richieste indirizzate a loro, il board no. */
export function approvalListCondition(actor: { type: string }, readCondition: SQL<boolean>): SQL {
  if (actor.type === "agent") return readCondition;
  return sql`(${readCondition}) and ${boardApprovalQueueCondition()}`;
}
