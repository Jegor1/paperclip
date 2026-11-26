// Catena autonoma (AGE-5208): quando un task passa a done o cancelled, Paperclip riprende subito la catena.
// A ogni task che lo aveva come bloccante e al task padre lascia il commento di sistema «AGE-x chiuso: riprendi»
// e, se l'assegnatario è un agente attivo, lo sveglia. Assegnatario utente o agente in pausa/dismesso: solo commento.
// Il meccanismo di wake è quello di Paperclip (heartbeat.wakeup): qui si decide chi commentare e chi svegliare.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { agents, issueRelations, issues, type Db } from "@paperclipai/db";

export type ChainTarget = {
  id: string;
  identifier: string | null;
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  motivo: "bloccante" | "padre";
};

const AGENTE_NON_SVEGLIABILE = new Set(["paused", "terminated", "pending_approval"]);

export function chainComment(identifier: string): string {
  return `${identifier} chiuso: riprendi`;
}

export function decideChainAction(
  target: Pick<ChainTarget, "assigneeAgentId" | "assigneeUserId" | "status">,
  agentStatus: string | null,
): { comment: boolean; wake: boolean } {
  if (target.status === "done" || target.status === "cancelled") return { comment: false, wake: false };
  if (!target.assigneeAgentId || agentStatus === null || AGENTE_NON_SVEGLIABILE.has(agentStatus)) {
    return { comment: true, wake: false };
  }
  return { comment: true, wake: target.status !== "backlog" };
}

export async function listChainTargets(
  db: Db,
  closed: { id: string; companyId: string; parentId: string | null },
): Promise<ChainTarget[]> {
  const cols = {
    id: issues.id,
    identifier: issues.identifier,
    status: issues.status,
    assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId,
  };
  const out: ChainTarget[] = [];
  const bloccati = await db
    .select(cols)
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
    .where(
      and(
        eq(issueRelations.companyId, closed.companyId),
        eq(issueRelations.type, "blocks"),
        eq(issueRelations.issueId, closed.id),
        isNull(issues.conversationAgentId),
      ),
    );
  for (const r of bloccati) out.push({ ...r, motivo: "bloccante" });
  if (closed.parentId) {
    const padre = await db
      .select(cols)
      .from(issues)
      .where(and(eq(issues.id, closed.parentId), eq(issues.companyId, closed.companyId)));
    for (const r of padre) out.push({ ...r, motivo: "padre" });
  }
  return out;
}

export async function agentStatuses(db: Db, agentIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(agentIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: agents.id, status: agents.status }).from(agents).where(inArray(agents.id, ids));
  return new Map(rows.map((r) => [r.id, String(r.status)]));
}

/** Commenta ogni task della catena (una volta ciascuno) e restituisce chi va svegliato. */
export async function resumeChain(input: {
  closed: { id: string; identifier: string | null };
  targets: ChainTarget[];
  agentStatus: (agentId: string) => Promise<string | null>;
  addComment: (issueId: string, body: string) => Promise<{ id: string } | null>;
}): Promise<Array<{ issueId: string; agentId: string; commentId: string | null; motivo: ChainTarget["motivo"] }>> {
  const body = chainComment(input.closed.identifier ?? input.closed.id);
  const visti = new Set<string>();
  const wake: Array<{ issueId: string; agentId: string; commentId: string | null; motivo: ChainTarget["motivo"] }> = [];
  for (const t of input.targets) {
    if (visti.has(t.id) || t.id === input.closed.id) continue;
    visti.add(t.id);
    const stato = t.assigneeAgentId ? await input.agentStatus(t.assigneeAgentId) : null;
    const azione = decideChainAction(t, stato);
    if (!azione.comment) continue;
    const comment = await input.addComment(t.id, body);
    if (azione.wake) wake.push({ issueId: t.id, agentId: t.assigneeAgentId!, commentId: comment?.id ?? null, motivo: t.motivo });
  }
  return wake;
}
