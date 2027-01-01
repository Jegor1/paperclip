// Catena autonoma (AGE-5208): quando un task passa a done o cancelled, Paperclip avvisa chi lo aspettava.
// - Task che lo aveva come bloccante: commento di sistema; a `done` e con assegnatario agente attivo, wake subito.
//   A `cancelled` il legame si chiude (AGE-8897) ma il lavoro NON è stato fatto: qui solo commento
//   («annullato, lavoro non fatto: decidi»); la wake «blocco annullato» con esito `cancelled` e motivo la manda
//   issueService.update dopo il commit (issue_blocker_cancelled, AGE-7104, AGE-9022).
// - Task padre: commento sempre; wake solo quando tutti i figli sono chiusi (se Paperclip lo ha già fatto con
//   issue_children_completed, la route non lo duplica).
// Assegnatario utente o agente in pausa/dismesso: solo commento. Il wake è quello di Paperclip (heartbeat.wakeup).
import { and, eq, inArray, isNull, notInArray } from "drizzle-orm";
import { agents, issueRelations, issues, type Db } from "@paperclipai/db";

export type ChainTarget = {
  id: string;
  identifier: string | null;
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  motivo: "bloccante" | "padre";
  /** solo per il padre: tutti i suoi figli sono done o cancelled */
  tuttiFigliChiusi: boolean;
};

const AGENTE_NON_SVEGLIABILE = new Set(["paused", "terminated", "pending_approval"]);

export function chainComment(identifier: string, closedStatus: string, motivo: ChainTarget["motivo"]): string {
  if (closedStatus === "cancelled") {
    return motivo === "bloccante"
      ? `${identifier} annullato, lavoro non fatto: il blocco non trattiene più questo task, decidi se procedere senza, sostituirlo o annullare`
      : `${identifier} annullato: decidi come proseguire`;
  }
  return `${identifier} chiuso: riprendi`;
}

export function decideChainAction(
  target: Pick<ChainTarget, "assigneeAgentId" | "assigneeUserId" | "status" | "motivo" | "tuttiFigliChiusi">,
  agentStatus: string | null,
  closedStatus: string,
): { comment: boolean; wake: boolean } {
  if (target.status === "done" || target.status === "cancelled") return { comment: false, wake: false };
  if (!target.assigneeAgentId || agentStatus === null || AGENTE_NON_SVEGLIABILE.has(agentStatus)) {
    return { comment: true, wake: false };
  }
  if (target.status === "backlog") return { comment: true, wake: false };
  if (target.motivo === "bloccante") return { comment: true, wake: closedStatus === "done" };
  return { comment: true, wake: target.tuttiFigliChiusi };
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
  for (const r of bloccati) out.push({ ...r, motivo: "bloccante", tuttiFigliChiusi: true });
  if (closed.parentId) {
    const padre = await db
      .select(cols)
      .from(issues)
      .where(and(eq(issues.id, closed.parentId), eq(issues.companyId, closed.companyId), isNull(issues.conversationAgentId)));
    if (padre.length > 0) {
      const aperti = await db
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.parentId, closed.parentId), eq(issues.companyId, closed.companyId), notInArray(issues.status, ["done", "cancelled"])))
        .limit(1);
      for (const r of padre) out.push({ ...r, motivo: "padre", tuttiFigliChiusi: aperti.length === 0 });
    }
  }
  return out;
}

export async function agentStatuses(db: Db, agentIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(agentIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: agents.id, status: agents.status }).from(agents).where(inArray(agents.id, ids));
  return new Map(rows.map((r) => [r.id, String(r.status)]));
}

/** Commenta ogni task della catena (una volta ciascuno, un errore non ferma gli altri) e restituisce chi va svegliato. */
export async function resumeChain(input: {
  closed: { id: string; identifier: string | null; status: string };
  targets: ChainTarget[];
  agentStatus: (agentId: string) => Promise<string | null>;
  isReady: (issueId: string) => Promise<boolean>;
  setTodo: (issueId: string) => Promise<boolean>;
  addComment: (issueId: string, body: string) => Promise<{ id: string } | null>;
  onError?: (issueId: string, err: unknown) => void;
}): Promise<Array<{ issueId: string; agentId: string; commentId: string | null; motivo: ChainTarget["motivo"] }>> {
  const visti = new Set<string>();
  const wake: Array<{ issueId: string; agentId: string; commentId: string | null; motivo: ChainTarget["motivo"] }> = [];
  const nome = input.closed.identifier ?? input.closed.id;
  for (const t of input.targets) {
    if (visti.has(t.id) || t.id === input.closed.id) continue;
    visti.add(t.id);
    try {
      // The first closed blocker is not enough when a task has several blockers.
      // Move the task before emitting its wake, so the assignee can check it out.
      if (t.motivo === "bloccante" && t.status === "blocked" && input.closed.status === "done") {
        if (!(await input.isReady(t.id))) continue;
        if (!(await input.setTodo(t.id))) continue;
        t.status = "todo";
      }
      const stato = t.assigneeAgentId ? await input.agentStatus(t.assigneeAgentId) : null;
      const azione = decideChainAction(t, stato, input.closed.status);
      if (!azione.comment) continue;
      const comment = await input.addComment(t.id, chainComment(nome, input.closed.status, t.motivo));
      if (azione.wake) wake.push({ issueId: t.id, agentId: t.assigneeAgentId!, commentId: comment?.id ?? null, motivo: t.motivo });
    } catch (err) {
      input.onError?.(t.id, err);
    }
  }
  return wake;
}
