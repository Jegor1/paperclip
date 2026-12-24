import { describe, expect, it } from "vitest";
import {
  AGENT_HUMAN_ASSIGNMENT_LABELS,
  agentBlockedTransitionError,
  agentHumanAssignmentError,
} from "../services/issue-agent-guards.js";

const live = { status: "todo", assigneeAgentId: "agent-1" };

describe("agentBlockedTransitionError (AGE-11038 A)", () => {
  it("accetta un blocker vivo: aperto, con agente, non in backlog", () => {
    expect(agentBlockedTransitionError({ blockers: [live], ownerAgentId: null })).toBeNull();
    expect(
      agentBlockedTransitionError({
        blockers: [{ status: "in_progress", assigneeAgentId: "a" }],
        ownerAgentId: null,
      }),
    ).toBeNull();
  });

  it("rifiuta senza blocker e senza descrittore", () => {
    expect(agentBlockedTransitionError({ blockers: [], ownerAgentId: null })).toMatch(/blocker|unblockDescriptor/);
  });

  it("rifiuta blocker chiusi, in backlog o senza agente", () => {
    for (const blocker of [
      { status: "done", assigneeAgentId: "a" },
      { status: "cancelled", assigneeAgentId: "a" },
      { status: "backlog", assigneeAgentId: "a" },
      { status: "todo", assigneeAgentId: null },
    ]) {
      expect(agentBlockedTransitionError({ blockers: [blocker], ownerAgentId: null })).not.toBeNull();
    }
  });

  it("basta un blocker vivo tra tanti", () => {
    expect(
      agentBlockedTransitionError({
        blockers: [{ status: "done", assigneeAgentId: "a" }, live],
        ownerAgentId: null,
      }),
    ).toBeNull();
  });

  it("accetta un unblockDescriptor con owner.agentId anche senza blocker", () => {
    expect(agentBlockedTransitionError({ blockers: [], ownerAgentId: "agent-1" })).toBeNull();
  });
});

describe("agentHumanAssignmentError (AGE-11038 B)", () => {
  it("rifiuta senza etichette", () => {
    expect(agentHumanAssignmentError({ labelNames: [] })).toMatch(/spesa/);
  });
  it("rifiuta con etichette qualunque", () => {
    expect(agentHumanAssignmentError({ labelNames: ["bug"] })).not.toBeNull();
  });
  it("accetta spesa e contatto-esterno", () => {
    for (const name of AGENT_HUMAN_ASSIGNMENT_LABELS) {
      expect(agentHumanAssignmentError({ labelNames: [name] })).toBeNull();
    }
  });
});
