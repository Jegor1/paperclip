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
    "Set blockedByIssueIds to the open issue this task waits on (create one for the person or agent who must act) " +
    "before marking it blocked. The blocker must be open, assigned and not in backlog; " +
    "alternatively pass an unblockDescriptor with owner.agentId."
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

interface AgentBlockerLookup {
  getById(id: string): Promise<(AgentBlockerCandidate & { companyId: string }) | null>;
  getRelationSummaries(issueId: string): Promise<{ blockedBy: AgentBlockerCandidate[] }>;
}

/**
 * Regola unica per ogni percorso con cui un agente cambia i blocker o il descrittore
 * di un task blocked (rotta PATCH, runner nativo, plugin): errore se resterebbe senza
 * blocker vivo ne' owner agente nel descrittore, altrimenti null.
 * `blockedByIssueIds` null = i blocker non cambiano, valgono quelli esistenti.
 */
export async function agentBlockersGuardError(
  lookup: AgentBlockerLookup,
  input: {
    companyId: string;
    existingIssueId: string | null;
    blockedByIssueIds: string[] | null;
    unblockDescriptor?: { owner?: unknown } | null;
  },
): Promise<string | null> {
  const blockers = input.blockedByIssueIds
    ? (
        await Promise.all([...new Set(input.blockedByIssueIds)].map((id) => lookup.getById(id)))
      ).filter((row): row is NonNullable<typeof row> => !!row && row.companyId === input.companyId)
    : input.existingIssueId
      ? (await lookup.getRelationSummaries(input.existingIssueId)).blockedBy
      : [];
  const owner = input.unblockDescriptor?.owner as { agentId?: string } | "board" | undefined;
  return agentBlockedTransitionError({
    blockers,
    ownerAgentId:
      owner && typeof owner === "object" && typeof owner.agentId === "string" ? owner.agentId : null,
  });
}
