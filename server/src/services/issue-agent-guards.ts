// AGE-11038: guardie lato server sulle richieste degli agenti.
// Prima esistevano solo nei prompt: un agente poteva mettere un task in
// `blocked` senza nessuno che lo risvegli, o assegnare task a un utente umano.

export const AGENT_HUMAN_ASSIGNMENT_LABELS = ["spesa", "contatto-esterno"] as const;

export interface AgentBlockerCandidate {
  status: string;
  assigneeAgentId: string | null;
}

/** Un blocker e' "vivo" se qualcuno lo sta per lavorare: aperto, con agente, non in backlog. */
export function isLiveAgentBlocker(blocker: AgentBlockerCandidate): boolean {
  return (
    blocker.status !== "done" &&
    blocker.status !== "cancelled" &&
    blocker.status !== "backlog" &&
    Boolean(blocker.assigneeAgentId)
  );
}

/** Messaggio di errore se l'agente non puo' portare il task in blocked, altrimenti null. */
export function agentBlockedTransitionError(input: {
  blockers: AgentBlockerCandidate[];
  ownerAgentId: string | null;
}): string | null {
  if (input.ownerAgentId) return null;
  if (input.blockers.some(isLiveAgentBlocker)) return null;
  return (
    "Un agente puo' mettere un task in blocked solo se ha almeno un blocker (blockedByIssueIds) " +
    "aperto, assegnato a un agente e non in backlog, oppure un unblockDescriptor con owner.agentId. " +
    "Altrimenti nessuno lo risveglia: lascia il task in todo/in_progress o assegna il blocker a un agente."
  );
}

/** Messaggio di errore se l'agente non puo' assegnare a un utente, altrimenti null. */
export function agentHumanAssignmentError(input: { labelNames: string[] }): string | null {
  const names = new Set(input.labelNames.map((name) => name.trim().toLowerCase()));
  if (AGENT_HUMAN_ASSIGNMENT_LABELS.some((label) => names.has(label))) return null;
  return (
    "Gli agenti non assegnano task a utenti umani (assigneeUserId), salvo spese o contatti esterni: " +
    `in quel caso aggiungi l'etichetta ${AGENT_HUMAN_ASSIGNMENT_LABELS.map((l) => `"${l}"`).join(" o ")}. ` +
    "Altrimenti assegna il task a un agente."
  );
}
