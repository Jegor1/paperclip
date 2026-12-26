import { describe, expect, it } from "vitest";
import { isAgentAddressedVerificationChange, verificaLineDiff } from "./verification-change-queue.js";

const approvatore = { agentId: "agent-1", nome: "Controllore", vendor: ["openai"] };

describe("isAgentAddressedVerificationChange", () => {
  it("is true for an open verification_change addressed to an agent", () => {
    expect(isAgentAddressedVerificationChange({ type: "verification_change", status: "pending", payload: { approvatoreIndicato: approvatore } })).toBe(true);
    expect(isAgentAddressedVerificationChange({ type: "verification_change", status: "revision_requested", payload: { approvatoreIndicato: approvatore } })).toBe(true);
  });

  it("is false for board-addressed, decided or other approvals", () => {
    expect(isAgentAddressedVerificationChange({ type: "verification_change", status: "pending", payload: { approvatoreIndicato: null } })).toBe(false);
    expect(isAgentAddressedVerificationChange({ type: "verification_change", status: "pending", payload: {} })).toBe(false);
    expect(isAgentAddressedVerificationChange({ type: "verification_change", status: "approved", payload: { approvatoreIndicato: approvatore } })).toBe(false);
    expect(isAgentAddressedVerificationChange({ type: "request_board_approval", status: "pending", payload: { approvatoreIndicato: approvatore } })).toBe(false);
    expect(isAgentAddressedVerificationChange({ type: "verification_change", status: "pending", payload: null })).toBe(false);
  });
});

describe("verificaLineDiff", () => {
  it("marks kept, removed and added lines in order", () => {
    expect(verificaLineDiff("- a\n- b\n- c", "- a\n- B\n- c\n- d")).toEqual([
      { kind: "uguale", text: "- a" },
      { kind: "tolta", text: "- b" },
      { kind: "aggiunta", text: "- B" },
      { kind: "uguale", text: "- c" },
      { kind: "aggiunta", text: "- d" },
    ]);
  });

  it("handles empty sides", () => {
    expect(verificaLineDiff("", "- x")).toEqual([{ kind: "aggiunta", text: "- x" }]);
    expect(verificaLineDiff("- x", "")).toEqual([{ kind: "tolta", text: "- x" }]);
  });
});
