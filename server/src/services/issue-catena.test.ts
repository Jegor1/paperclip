import { describe, expect, it } from "vitest";
import { chainComment, decideChainAction, resumeChain } from "./issue-catena.js";

describe("catena autonoma (AGE-5208 B, dopo la revisione)", () => {
  const T = (o: any = {}) => ({ assigneeAgentId: "a1", assigneeUserId: null, status: "blocked", motivo: "bloccante" as const, tuttiFigliChiusi: true, ...o });
  it("commenti: chiuso «riprendi», annullato «lavoro non fatto, decidi»", () => {
    expect(chainComment("AGE-12", "done", "bloccante")).toBe("AGE-12 chiuso: riprendi");
    expect(chainComment("AGE-12", "cancelled", "bloccante")).toBe("AGE-12 annullato, lavoro non fatto: il blocco non trattiene più questo task, decidi se procedere senza, sostituirlo o annullare");
    expect(chainComment("AGE-12", "done", "padre")).toBe("AGE-12 chiuso: riprendi");
    expect(chainComment("AGE-12", "cancelled", "padre")).toMatch(/^AGE-12 annullato: /);
    expect(chainComment("AGE-12", "cancelled", "padre")).not.toMatch(/riprendi/);
  });
  it("bloccante done: sveglia un agente attivo; in pausa, dismesso, utente, backlog: solo commento", () => {
    expect(decideChainAction(T(), "idle", "done")).toEqual({ comment: true, wake: true });
    expect(decideChainAction(T(), "paused", "done")).toEqual({ comment: true, wake: false });
    expect(decideChainAction(T(), "terminated", "done")).toEqual({ comment: true, wake: false });
    expect(decideChainAction(T(), null, "done")).toEqual({ comment: true, wake: false });
    expect(decideChainAction(T({ assigneeAgentId: null, assigneeUserId: "u" }), null, "done")).toEqual({ comment: true, wake: false });
    expect(decideChainAction(T({ status: "backlog" }), "idle", "done")).toEqual({ comment: true, wake: false });
    expect(decideChainAction(T({ status: "done" }), "idle", "done")).toEqual({ comment: false, wake: false });
  });
  it("bloccante cancelled: solo commento, il dipendente non si sveglia (resta irrisolto)", () => {
    expect(decideChainAction(T(), "idle", "cancelled")).toEqual({ comment: true, wake: false });
  });
  it("padre: commento sempre, wake solo se tutti i figli sono chiusi", () => {
    expect(decideChainAction(T({ motivo: "padre", tuttiFigliChiusi: false }), "idle", "done")).toEqual({ comment: true, wake: false });
    expect(decideChainAction(T({ motivo: "padre", tuttiFigliChiusi: true }), "idle", "done")).toEqual({ comment: true, wake: true });
    expect(decideChainAction(T({ motivo: "padre", tuttiFigliChiusi: true }), "idle", "cancelled")).toEqual({ comment: true, wake: true });
  });
  it("resumeChain: ogni task una volta, un errore su uno non perde gli altri", async () => {
    const commenti: Array<[string, string]> = [];
    const targets = [
      { id: "t1", identifier: "AGE-2", status: "blocked", assigneeAgentId: "a1", assigneeUserId: null, motivo: "bloccante" as const, tuttiFigliChiusi: true },
      { id: "tX", identifier: "AGE-9", status: "blocked", assigneeAgentId: "a1", assigneeUserId: null, motivo: "bloccante" as const, tuttiFigliChiusi: true },
      { id: "t2", identifier: "AGE-3", status: "blocked", assigneeAgentId: "a2", assigneeUserId: null, motivo: "bloccante" as const, tuttiFigliChiusi: true },
      { id: "t3", identifier: "AGE-4", status: "todo", assigneeAgentId: null, assigneeUserId: "u", motivo: "bloccante" as const, tuttiFigliChiusi: true },
      { id: "t1", identifier: "AGE-2", status: "blocked", assigneeAgentId: "a1", assigneeUserId: null, motivo: "padre" as const, tuttiFigliChiusi: true },
    ];
    const errori: string[] = [];
    const r = await resumeChain({
      closed: { id: "c", identifier: "AGE-1", status: "done" },
      targets,
      agentStatus: async (id) => (id === "a2" ? "paused" : "idle"),
      isReady: async () => true,
      setTodo: async () => true,
      addComment: async (issueId, body) => { if (issueId === "tX") throw new Error("boom"); commenti.push([issueId, body]); return { id: "cm-" + issueId }; },
      onError: (id) => errori.push(id),
    });
    expect(commenti.map((c) => c[0])).toEqual(["t1", "t2", "t3"]);
    expect(errori).toEqual(["tX"]);
    expect(r.map((x) => x.issueId)).toEqual(["t1"]);
    expect(r[0]).toMatchObject({ agentId: "a1", commentId: "cm-t1" });
  });
  it("sblocca in todo e sveglia solo dopo la chiusura di tutti i blocchi", async () => {
    const stati = new Map([["pronto", "blocked"], ["attende", "blocked"]]);
    const targets = [...stati.keys()].map((id) => ({
      id, identifier: id, status: "blocked", assigneeAgentId: "a1", assigneeUserId: null,
      motivo: "bloccante" as const, tuttiFigliChiusi: true,
    }));
    const wake = await resumeChain({
      closed: { id: "blocco", identifier: "AGE-1", status: "done" },
      targets,
      agentStatus: async () => "idle",
      isReady: async (id) => id === "pronto",
      setTodo: async (id) => { stati.set(id, "todo"); return true; },
      addComment: async () => ({ id: "commento" }),
    });
    expect(stati).toEqual(new Map([["pronto", "todo"], ["attende", "blocked"]]));
    expect(wake.map((entry) => entry.issueId)).toEqual(["pronto"]);
  });
});
