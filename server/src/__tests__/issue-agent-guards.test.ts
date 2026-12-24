import { describe, expect, it } from "vitest";
import {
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
    expect(agentBlockedTransitionError({ blockers: [], ownerAgentId: null })).toMatch(/Set blockedByIssueIds to the open issue this task waits on/);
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

  it("un blocker assegnato a un utente conta come vivo (per-jegor)", () => {
    expect(
      agentBlockedTransitionError({
        blockers: [{ status: "todo", assigneeAgentId: null, assigneeUserId: "u1" }],
        ownerAgentId: null,
      }),
    ).toBeNull();
  });

  it("accetta un unblockDescriptor con owner.agentId anche senza blocker", () => {
    expect(agentBlockedTransitionError({ blockers: [], ownerAgentId: "agent-1" })).toBeNull();
  });
});

describe("agentHumanAssignmentError (AGE-11038 B)", () => {
  it("rifiuta senza marcatore", () => {
    expect(agentHumanAssignmentError({ description: "ciao", creatorAgentId: "a" })).toMatch(/per-jegor/);
    expect(agentHumanAssignmentError({ description: null, creatorAgentId: null })).not.toBeNull();
  });
  it("accetta Materia riservata: R<n> a inizio riga", () => {
    expect(
      agentHumanAssignmentError({ description: "Materia riservata: R3\n\ntesto", creatorAgentId: "a" }),
    ).toBeNull();
    expect(
      agentHumanAssignmentError({ description: "x\n  materia riservata: r9 resto", creatorAgentId: "a" }),
    ).toBeNull();
  });
  it("rifiuta il marcatore a meta' riga o con R0", () => {
    expect(agentHumanAssignmentError({ description: "vedi Materia riservata: R3", creatorAgentId: "a" })).not.toBeNull();
    expect(agentHumanAssignmentError({ description: "Materia riservata: R0", creatorAgentId: "a" })).not.toBeNull();
  });
  it("Impegno di Jegor solo per gli agenti in lista", () => {
    const d = "Impegno di Jegor: chiamare";
    expect(agentHumanAssignmentError({ description: d, creatorAgentId: "a", impegnoAgentIds: ["a"] })).toBeNull();
    expect(agentHumanAssignmentError({ description: d, creatorAgentId: "b", impegnoAgentIds: ["a"] })).not.toBeNull();
    expect(agentHumanAssignmentError({ description: d, creatorAgentId: "a", impegnoAgentIds: [] })).not.toBeNull();
  });
});
