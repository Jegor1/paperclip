import { describe, expect, it, vi } from "vitest";
import { replacementForUnavailableAgent, transferUnavailableAgentTasks } from "./unavailable-agent-tasks.js";

const { update, addComment, persistActivity } = vi.hoisted(() => ({ update: vi.fn(), addComment: vi.fn(), persistActivity: vi.fn() }));
vi.mock("./issues.js", () => ({ issueService: () => ({ update, addComment }) }));
vi.mock("./activity-log.js", () => ({ persistActivity }));

describe("trasferimento task da agente non attivo", () => {
  const source = { id: "old-it", name: "IT dismesso 08-11", role: "general", status: "terminated" };
  it("sceglie il successore attivo con lo stesso nome di ruolo, escludendo un altro dismesso", () => {
    expect(replacementForUnavailableAgent(source, [
      source,
      { id: "paused-it", name: "IT", role: "general", status: "paused" },
      { id: "new-it", name: "IT", role: "general", status: "idle" },
      { id: "direction", name: "Direzione", role: "general", status: "idle" },
    ])?.id).toBe("new-it");
  });
  it("passa alla Direzione quando il ruolo corrispondente non è attivo", () => {
    expect(replacementForUnavailableAgent(source, [
      source,
      { id: "paused-it", name: "IT", role: "general", status: "paused" },
      { id: "direction", name: "Direzione", role: "general", status: "idle" },
    ])?.id).toBe("direction");
  });
  it("riassegna il task ordinario, lascia la chat al suo agente e traccia entrambi senza fallire", async () => {
    update.mockReset();
    addComment.mockReset();
    persistActivity.mockReset();
    update.mockImplementation(async (id: string) => id === "task-broken"
      ? Promise.reject(new Error("db says no"))
      : { assigneeAgentId: "new-it" });
    addComment.mockResolvedValue({ id: "comment" });
    const reads = [
      [
        { id: "old-it", name: "IT dismesso 08-11", role: "general", status: "terminated" },
        { id: "new-it", name: "IT", role: "general", status: "idle" },
      ],
      [
        { id: "task-1", identifier: "AGE-2456", conversationAgentId: null },
        { id: "chat-1", identifier: "AGE-2457", conversationAgentId: "old-it" },
        { id: "bound-1", identifier: "AGE-2458", conversationAgentId: null },
        { id: "task-broken", identifier: "AGE-2459", conversationAgentId: null },
      ],
      [{ issueId: "bound-1" }],
    ];
    const tx: any = {
      select: () => ({ from: () => ({ where: async () => reads.shift() }) }),
      transaction: async (fn: (sp: unknown) => Promise<unknown>) => fn(tx),
    };
    expect(await transferUnavailableAgentTasks(tx, "company", "old-it")).toEqual({
      transferred: ["AGE-2456"],
      kept: [
        { task: "AGE-2457", reason: "conversation_identity_fixed" },
        { task: "AGE-2458", reason: "chat_binding_agent_locked" },
        { task: "AGE-2459", reason: "transfer_failed" },
      ],
      replacementId: "new-it",
    });
    expect(update).toHaveBeenCalledWith("task-1", { assigneeAgentId: "new-it", companyGuard: "company" });
    expect(update).not.toHaveBeenCalledWith("chat-1", expect.anything());
    expect(update).not.toHaveBeenCalledWith("bound-1", expect.anything());
    expect(addComment).toHaveBeenCalledWith("task-1", expect.stringContaining("IT dismesso 08-11"), {}, { authorType: "system" });
    expect(persistActivity).toHaveBeenCalledTimes(3);
    expect(persistActivity).toHaveBeenCalledWith(tx, expect.objectContaining({
      action: "issue.unavailable_agent_handoff_skipped", entityId: "chat-1",
      details: expect.objectContaining({ reason: "conversation_identity_fixed" }),
    }));
  });

  it("senza sostituto attivo non lancia: traccia i task rimasti", async () => {
    persistActivity.mockReset();
    update.mockReset();
    const reads = [
      [{ id: "old-it", name: "IT", role: "general", status: "paused" }],
      [{ id: "task-1", identifier: "AGE-1", conversationAgentId: null }],
      [],
    ];
    const tx: any = { select: () => ({ from: () => ({ where: async () => reads.shift() }) }) };
    expect(await transferUnavailableAgentTasks(tx, "company", "old-it")).toEqual({
      transferred: [], kept: [{ task: "AGE-1", reason: "no_active_replacement" }], replacementId: null,
    });
    expect(update).not.toHaveBeenCalled();
    expect(persistActivity).toHaveBeenCalledTimes(1);
  });
});
