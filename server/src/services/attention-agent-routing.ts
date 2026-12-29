// AGE-12946: decide quando una voce di /attention ha un agente che può agirci e quindi non va alla board.

export const AGENT_ROUTABLE_ISSUE_STATUSES: ReadonlySet<string> = new Set(["todo", "in_progress", "blocked", "in_review"]);

export type AgentRoutingIssue = {
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  reviewPolicy?: string | null;
};

/** Il task ha un agente invocabile che può agirci (non human_only, non di un utente, stato lavorabile). */
export function issueHasInvokableAgentPath(issue: AgentRoutingIssue, assigneeInvokable: boolean): boolean {
  return Boolean(issue.assigneeAgentId)
    && !issue.assigneeUserId
    && issue.reviewPolicy !== "human_only"
    && AGENT_ROUTABLE_ISSUE_STATUSES.has(issue.status)
    && assigneeInvokable;
}

/** Blocker terminale: resta alla board se non ha un percorso agente. */
export function terminalBlockerStaysWithBoard(issue: AgentRoutingIssue, assigneeInvokable: boolean): boolean {
  return !issueHasInvokableAgentPath(issue, assigneeInvokable);
}

export const BOARD_ONLY_RECOVERY_CAUSES: ReadonlySet<string> = new Set(["native_provider_usage_limit"]);

/** Azione di recupero con proprietà `board` da passare all'agente del task di origine. */
export function recoveryActionShouldLeaveBoard(
  action: { ownerType: string; cause: string },
  source: AgentRoutingIssue | null | undefined,
  assigneeInvokable: boolean,
): boolean {
  return action.ownerType === "board"
    && !BOARD_ONLY_RECOVERY_CAUSES.has(action.cause)
    && Boolean(source)
    && issueHasInvokableAgentPath(source!, assigneeInvokable);
}
