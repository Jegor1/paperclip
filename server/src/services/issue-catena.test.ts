import { describe, expect, it } from "vitest";
import { chainComment, decideChainAction, resumeChain } from "./issue-catena.js";

describe("catena autonoma (AGE-5208 B)", () => {
  it("il commento di sistema è «AGE-x chiuso: riprendi»", () => {
    expect(chainComment("AGE-12")).toBe("AGE-12 chiuso: riprendi");
  });
  it("sveglia un agente attivo", () => {
    expect(decideChainAction({ assigneeAgentId: "a1", assigneeUserId: null, status: "blocked" }, "idle")).toEqual({ comment: true, wake: true });
    expect(decideChainAction({ assigneeAgentId: "a1", assigneeUserId: null, status: "in_progress" }, "running")).toEqual({ comment: true, wake: true });
  });
  it("agente in pausa o dismesso: solo commento", () => {
    expect(decideChainAction({ assigneeAgentId: "a1", assigneeUserId: null, status: "blocked" }, "paused")).toEqual({ comment: true, wake: false });
    expect(decideChainAction({ assigneeAgentId: "a1", assigneeUserId: null, status: "blocked" }, "terminated")).toEqual({ comment: true, wake: false });
    expect(decideChainAction({ assigneeAgentId: "a1", assigneeUserId: null, status: "blocked" }, null)).toEqual({ comment: true, wake: false });
  });
  it("assegnatario utente: solo commento", () => {
    expect(decideChainAction({ assigneeAgentId: null, assigneeUserId: "u1", status: "todo" }, null)).toEqual({ comment: true, wake: false });
  });
  it("task chiuso: niente; task in backlog: solo commento", () => {
    expect(decideChainAction({ assigneeAgentId: "a1", assigneeUserId: null, status: "done" }, "idle")).toEqual({ comment: false, wake: false });
    expect(decideChainAction({ assigneeAgentId: "a1", assigneeUserId: null, status: "cancelled" }, "idle")).toEqual({ comment: false, wake: false });
    expect(decideChainAction({ assigneeAgentId: "a1", assigneeUserId: null, status: "backlog" }, "idle")).toEqual({ comment: true, wake: false });
  });
  it("resumeChain: bloccati e padre, ognuno una volta; commenta tutti, sveglia solo gli agenti attivi", async () => {
    const commenti: Array<[string, string]> = [];
    const targets = [
      { id: "t1", identifier: "AGE-2", status: "blocked", assigneeAgentId: "a1", assigneeUserId: null, motivo: "bloccante" as const },
      { id: "t2", identifier: "AGE-3", status: "blocked", assigneeAgentId: "a2", assigneeUserId: null, motivo: "bloccante" as const },
      { id: "t3", identifier: "AGE-4", status: "todo", assigneeAgentId: null, assigneeUserId: "u", motivo: "bloccante" as const },
      { id: "t1", identifier: "AGE-2", status: "blocked", assigneeAgentId: "a1", assigneeUserId: null, motivo: "padre" as const },
    ];
    const r = await resumeChain({
      closed: { id: "c", identifier: "AGE-1" },
      targets,
      agentStatus: async (id) => (id === "a2" ? "paused" : "idle"),
      addComment: async (issueId, body) => { commenti.push([issueId, body]); return { id: "cm-" + issueId }; },
    });
    expect(commenti).toEqual([["t1", "AGE-1 chiuso: riprendi"], ["t2", "AGE-1 chiuso: riprendi"], ["t3", "AGE-1 chiuso: riprendi"]]);
    expect(r.map((x) => x.issueId)).toEqual(["t1"]);
    expect(r[0]).toMatchObject({ agentId: "a1", commentId: "cm-t1" });
  });
});
