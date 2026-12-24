// AGE-11038: guardie lato server sulle richieste degli agenti.
// Prima esistevano solo nei prompt: un agente poteva mettere un task in
// `blocked` senza nessuno che lo risvegli, o assegnare task a un utente umano.

export interface AgentBlockerCandidate {
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId?: string | null;
}

/**
 * Un blocker e' "vivo" se qualcuno lo sta per lavorare: aperto, non in backlog,
 * assegnato a un agente o a un utente (flusso per-jegor: sottotask a Jegor,
 * padre in blocked).
 */
export function isLiveAgentBlocker(blocker: AgentBlockerCandidate): boolean {
  return (
    blocker.status !== "done" &&
    blocker.status !== "cancelled" &&
    blocker.status !== "backlog" &&
    Boolean(blocker.assigneeAgentId || blocker.assigneeUserId)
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
    "aperto, assegnato e non in backlog, oppure un unblockDescriptor con owner.agentId. " +
    "Altrimenti nessuno lo risveglia: lascia il task in todo/in_progress o assegna il blocker a un agente."
  );
}

const MATERIA_RISERVATA = /^\s*Materia riservata:\s*R[1-9]\b/im;
const IMPEGNO_DI_JEGOR = /^\s*Impegno di Jegor\b/im;

/** Id degli agenti autorizzati a scrivere «Impegno di Jegor», da PAPERCLIP_IMPEGNO_AGENT_IDS (csv). */
export function impegnoAgentIdsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.PAPERCLIP_IMPEGNO_AGENT_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

export const AGENT_HUMAN_ASSIGNMENT_MESSAGE =
  "Gli agenti non assegnano task a utenti umani (assigneeUserId): togli assigneeUserId e assegna il task a un agente. " +
  "Se è una materia riservata a Jegor (R1-R9 di ruoli/regole/decisioni.md) crea la richiesta con per-jegor, " +
  "che scrive in testa alla descrizione «Materia riservata: R<n>».";

/** Messaggio di errore se l'agente non puo' assegnare a un utente, altrimenti null. */
export function agentHumanAssignmentError(input: {
  description: string | null | undefined;
  creatorAgentId: string | null | undefined;
  impegnoAgentIds?: string[];
}): string | null {
  const description = input.description ?? "";
  if (MATERIA_RISERVATA.test(description)) return null;
  const impegnoIds = input.impegnoAgentIds ?? impegnoAgentIdsFromEnv();
  if (
    input.creatorAgentId &&
    impegnoIds.includes(input.creatorAgentId) &&
    IMPEGNO_DI_JEGOR.test(description)
  ) {
    return null;
  }
  return AGENT_HUMAN_ASSIGNMENT_MESSAGE;
}
