import { describe, expect, it } from "vitest";
import {
  buildCouncilDossier,
  councilPanel,
  evaluateFireTrigger,
  evaluateHireTrigger,
  prepareHire,
  prepareFire,
  validateCouncilOpinion,
} from "./clipcity-government.js";

describe("FR-050 council", () => {
  it("T063 one judge per active provider and a rotating supreme from a different provider", () => {
    const first = councilPanel(12, ["openai", "anthropic", "openai", "google"], "openai");
    const second = councilPanel(13, ["google", "anthropic", "openai"], "openai");
    expect(first.judges).toEqual(["anthropic", "google", "openai"]);
    expect(first.supremeProvider).not.toBe("openai");
    expect(second.supremeProvider).not.toBe("openai");
    expect(first.supremeProvider).not.toBe(second.supremeProvider);
  });

  it("T063 suspends the case when there is only one provider", () => {
    expect(councilPanel(1, ["openai"], "openai")).toMatchObject({ status: "suspended", judges: [] });
  });

  it("T063 pseudonymizes identity and discards unsupported JSON fact references", () => {
    const dossier = buildCouncilDossier({ agentId: "secret-id", name: "Private Name", provider: "openai", facts: [{ ref: "F1", text: "Two serious fines" }] });
    expect(JSON.stringify(dossier)).not.toMatch(/secret-id|Private Name|openai/);
    expect(dossier.subject).toBe("Agent A");
    expect(validateCouncilOpinion(JSON.stringify({ decision: "fire", confidence: 0.8, for: [{ ref: "F1", reason: "Repeated harm" }, { ref: "BAD", reason: "Unknown" }], against: [], missing: [], reason: "Supported by F1" }), dossier).for).toEqual([{ ref: "F1", reason: "Repeated harm" }]);
    expect(() => validateCouncilOpinion(JSON.stringify({ decision: "fire", confidence: 1, for: [], against: [], missing: [], reason: "x".repeat(801) }), dossier)).toThrow();
  });
});

describe("FR-050 data triggers", () => {
  it("T064 fires only after 60 days and a current threshold, with a 30-day keep cooldown", () => {
    const data = { tenureDays: 60, performanceLastTwoMonths: [0.49, 0.49], points30Days: 0, seriousFines60Days: 0, reopened60Days: 0, completed60Days: 10, daysSinceKeep: 31 };
    expect(evaluateFireTrigger(data).reasons).toContain("performance");
    expect(evaluateFireTrigger({ ...data, tenureDays: 59 }).eligible).toBe(false);
    expect(evaluateFireTrigger({ ...data, daysSinceKeep: 29 }).eligible).toBe(false);
    expect(evaluateFireTrigger({ ...data, performanceLastTwoMonths: [0.49, 0.5], points30Days: -10 }).reasons).toContain("points");
    expect(evaluateFireTrigger({ ...data, performanceLastTwoMonths: [1, 1], seriousFines60Days: 2 }).reasons).toContain("serious_fines");
    expect(evaluateFireTrigger({ ...data, performanceLastTwoMonths: [1, 1], reopened60Days: 3 }).reasons).toContain("reopened");
  });

  it("T064 hires for seven consecutive days above 25 open tasks or a vacancy, never on an agent request", () => {
    const base = { openTasksPerAgentLastSevenDays: [26, 26, 26, 26, 26, 26, 26], vacant: false, headcount: 20 };
    expect(evaluateHireTrigger({ ...base, source: "scheduled" }).eligible).toBe(true);
    expect(evaluateHireTrigger({ ...base, openTasksPerAgentLastSevenDays: [26, 26, 25, 26, 26, 26, 26], source: "scheduled" }).eligible).toBe(false);
    expect(evaluateHireTrigger({ ...base, source: "agent" }).eligible).toBe(false);
    expect(evaluateHireTrigger({ ...base, headcount: 300, source: "scheduled" }).eligible).toBe(false);
    expect(evaluateHireTrigger({ ...base, vacant: true, openTasksPerAgentLastSevenDays: [], source: "scheduled" }).eligible).toBe(true);
  });
});

describe("FR-051 and FR-052 lifecycle", () => {
  it("T065 requires all three hire document sections, chooses provider in software, saves prompt v1 and emits a notice", () => {
    const prepared = prepareHire({ source: "scheduled", role: "architect", companyId: "c1", contribution: "Design road access", profession: "Architects plan safe buildings", prompt: "Plan accessible city layouts", providers: [{ id: "alpha", performance: 0.8, cost: 5 }, { id: "beta", performance: 0.9, cost: 7 }] });
    expect(prepared.caseDoc).toEqual({ contribution: "Design road access", profession: "Architects plan safe buildings", prompt: "Plan accessible city layouts" });
    expect(prepared.providerId).toBe("beta");
    expect(prepared.promptVersion).toMatchObject({ version: 1, content: "Plan accessible city layouts" });
    expect(prepared.notice).toMatchObject({ kind: "hired", role: "architect", companyId: "c1" });
    expect(prepared.notice).not.toHaveProperty("request");
    expect(() => prepareHire({ source: "scheduled", role: "architect", companyId: "c1", contribution: "", profession: "p", prompt: "q", providers: [{ id: "alpha", performance: 1, cost: 1 }] })).toThrow();
  });

  it("T065 returns coins to bank and tasks to manager; provider replacement inherits the account", () => {
    expect(prepareFire({ source: "scheduled", balanceCoins: 75, taskIds: ["t1"], managerId: "m1" })).toMatchObject({ bankTransferCoins: 75, reassignments: [{ taskId: "t1", assigneeAgentId: "m1" }] });
    expect(prepareFire({ source: "scheduled", balanceCoins: 75, taskIds: [], managerId: "m1", replacementAgentId: "a2", accountId: "acc1" })).toMatchObject({ bankTransferCoins: 0, accountTransfer: { accountId: "acc1", newOwnerAgentId: "a2" } });
    expect(() => prepareFire({ source: "agent", balanceCoins: 1, taskIds: [], managerId: "m1" })).toThrow();
  });
});
