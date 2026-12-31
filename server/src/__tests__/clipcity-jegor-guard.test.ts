import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Request } from "express";
import {
  JEGOR_OUTSIDE_WORLD_CODE,
  assertAgentAssignmentToUserAllowed,
  assertAgentMentionAllowed,
  reservedMatterOf,
} from "../services/clipcity-jegor-guard.js";

const agent = { actor: { type: "agent" } } as unknown as Request;
const board = { actor: { type: "board" } } as unknown as Request;
const mention = "ciao [@Jegor](user://u1) guarda";

function code(fn: () => void) {
  try {
    fn();
  } catch (error) {
    return (error as { status?: number; details?: { code?: string } }).status === 422
      ? (error as { details?: { code?: string } }).details?.code
      : "other";
  }
  return null;
}

describe("Jegor outside the world (T044, FR-033)", () => {
  beforeAll(() => { process.env.CLIPCITY_JEGOR_USER_IDS = "u1"; });
  afterAll(() => { delete process.env.CLIPCITY_JEGOR_USER_IDS; });

  it("without CLIPCITY_JEGOR_USER_IDS the guard is off for everyone", () => {
    delete process.env.CLIPCITY_JEGOR_USER_IDS;
    try {
      expect(code(() => assertAgentAssignmentToUserAllowed(agent, { assigneeUserId: "u1", description: "" }))).toBeNull();
      expect(code(() => assertAgentMentionAllowed(agent, { commentBody: mention, issueDescription: "" }))).toBeNull();
    } finally {
      process.env.CLIPCITY_JEGOR_USER_IDS = "u1";
    }
  });

  it.each(["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9"])("accepts the reserved matter %s", (matter) => {
    const description = `Materia riservata: ${matter}\nCosa cambia per te...`;
    expect(reservedMatterOf(description)).toBe(Number(matter.slice(1)));
    expect(code(() => assertAgentAssignmentToUserAllowed(agent, { assigneeUserId: "u1", description }))).toBeNull();
    expect(code(() => assertAgentMentionAllowed(agent, { commentBody: mention, issueDescription: description }))).toBeNull();
  });

  it.each(["", "Decidi tu l'assunzione", "Materia riservata: R0", "Materia riservata: R10", "Materia riservata: Rx", "ciao\nMateria riservata: R1"])(
    "rejects with 422 outside R1-R9: %j",
    (description) => {
      expect(code(() => assertAgentAssignmentToUserAllowed(agent, { assigneeUserId: "u1", description }))).toBe(JEGOR_OUTSIDE_WORLD_CODE);
      expect(code(() => assertAgentMentionAllowed(agent, { commentBody: mention, issueDescription: description }))).toBe(JEGOR_OUTSIDE_WORLD_CODE);
    },
  );

  it("interaction addressed to Jegor (POST /issues/:id/interactions uses addresseeUserId as assignee): 422 without R1-R9, ok with it", () => {
    const call = (description: string) => () => assertAgentAssignmentToUserAllowed(agent, { assigneeUserId: "u1", description });
    expect(code(call("Decidi tu"))).toBe(JEGOR_OUTSIDE_WORLD_CODE);
    expect(code(call("Materia riservata: R4\nx"))).toBeNull();
    expect(code(() => assertAgentAssignmentToUserAllowed(agent, { assigneeUserId: null, description: "" }))).toBeNull();
  });

  it("the comment itself can declare the matter", () => {
    expect(code(() => assertAgentMentionAllowed(agent, { commentBody: `Materia riservata: R7\n${mention}`, issueDescription: "" }))).toBeNull();
  });

  it("ignores assignments to agents, comments without mentions and board actors", () => {
    expect(code(() => assertAgentAssignmentToUserAllowed(agent, { assigneeUserId: null, description: "" }))).toBeNull();
    expect(code(() => assertAgentMentionAllowed(agent, { commentBody: "nessuna menzione", issueDescription: "" }))).toBeNull();
    expect(code(() => assertAgentAssignmentToUserAllowed(board, { assigneeUserId: "u1", description: "" }))).toBeNull();
    expect(code(() => assertAgentMentionAllowed(board, { commentBody: mention, issueDescription: "" }))).toBeNull();
  });

  it("with CLIPCITY_JEGOR_USER_IDS set, only Jegor is protected (FR-033)", () => {
    process.env.CLIPCITY_JEGOR_USER_IDS = "jegor-id";
    try {
      expect(code(() => assertAgentAssignmentToUserAllowed(agent, { assigneeUserId: "other", description: "" }))).toBeNull();
      expect(code(() => assertAgentAssignmentToUserAllowed(agent, { assigneeUserId: "jegor-id", description: "" }))).toBe(JEGOR_OUTSIDE_WORLD_CODE);
      expect(code(() => assertAgentMentionAllowed(agent, { commentBody: "[@X](user://other)", issueDescription: "" }))).toBeNull();
      expect(code(() => assertAgentMentionAllowed(agent, { commentBody: "[@J](user://jegor-id)", issueDescription: "" }))).toBe(JEGOR_OUTSIDE_WORLD_CODE);
    } finally {
      process.env.CLIPCITY_JEGOR_USER_IDS = "u1";
    }
  });
});
