import { describe, expect, it } from "vitest";
import {
  issueHasInvokableAgentPath,
  recoveryActionShouldLeaveBoard,
  terminalBlockerStaysWithBoard,
} from "../services/attention-agent-routing.js";

const agentIssue = (over: Partial<Parameters<typeof issueHasInvokableAgentPath>[0]> = {}) => ({
  status: "blocked", assigneeAgentId: "agent-1", assigneeUserId: null, reviewPolicy: null, ...over,
});

describe("terminalBlockerStaysWithBoard (AGE-12946)", () => {
  it.each(["todo", "in_progress", "blocked", "in_review"])("%s con agente invocabile va allo Sbloccatore", (status) => {
    expect(terminalBlockerStaysWithBoard(agentIssue({ status }), true)).toBe(false);
  });
  it("resta alla board: human_only, assegnatario utente, senza agente, agente non invocabile, backlog", () => {
    expect(terminalBlockerStaysWithBoard(agentIssue({ reviewPolicy: "human_only" }), true)).toBe(true);
    expect(terminalBlockerStaysWithBoard(agentIssue({ assigneeUserId: "u1" }), true)).toBe(true);
    expect(terminalBlockerStaysWithBoard(agentIssue({ assigneeAgentId: null }), true)).toBe(true);
    expect(terminalBlockerStaysWithBoard(agentIssue(), false)).toBe(true);
    expect(terminalBlockerStaysWithBoard(agentIssue({ status: "backlog" }), true)).toBe(true);
  });
});

describe("recoveryActionShouldLeaveBoard (AGE-12946)", () => {
  const board = { ownerType: "board", cause: "stranded_assigned_issue" };
  it("board + task con agente invocabile: lascia la board", () => {
    expect(recoveryActionShouldLeaveBoard(board, agentIssue({ status: "in_progress" }), true)).toBe(true);
  });
  it("resta alla board: owner user, limite provider, human_only, utente, agente non invocabile, task chiuso, senza task", () => {
    expect(recoveryActionShouldLeaveBoard({ ownerType: "user", cause: "x" }, agentIssue(), true)).toBe(false);
    expect(recoveryActionShouldLeaveBoard({ ownerType: "board", cause: "native_provider_usage_limit" }, agentIssue(), true)).toBe(false);
    expect(recoveryActionShouldLeaveBoard(board, agentIssue({ reviewPolicy: "human_only" }), true)).toBe(false);
    expect(recoveryActionShouldLeaveBoard(board, agentIssue({ assigneeUserId: "u1" }), true)).toBe(false);
    expect(recoveryActionShouldLeaveBoard(board, agentIssue(), false)).toBe(false);
    expect(recoveryActionShouldLeaveBoard(board, agentIssue({ status: "done" }), true)).toBe(false);
    expect(recoveryActionShouldLeaveBoard(board, null, true)).toBe(false);
  });
});
