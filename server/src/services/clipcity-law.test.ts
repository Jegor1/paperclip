import { describe, expect, it, vi } from "vitest";
import { createLawSearch, INITIAL_CITY_RULES, INITIAL_LAWS } from "./clipcity-law.js";

describe("FR-057 legal corpus (T073)", () => {
  it("keeps versioned English laws and city rules in separate initial corpora", () => {
    expect(INITIAL_LAWS.length).toBeGreaterThanOrEqual(4);
    expect(INITIAL_CITY_RULES.length).toBeGreaterThanOrEqual(3);
    expect(INITIAL_LAWS.every((row) => row.id.startsWith("LAW-") && row.version === 1 && /[A-Za-z]/.test(row.bodyEn))).toBe(true);
    expect(INITIAL_CITY_RULES.every((row) => row.id.startsWith("RULE-") && row.version === 1 && /[A-Za-z]/.test(row.bodyEn))).toBe(true);
    expect(new Set([...INITIAL_LAWS, ...INITIAL_CITY_RULES].map((row) => row.id)).size).toBe(INITIAL_LAWS.length + INITIAL_CITY_RULES.length);
  });

  it("law_search is available only to a lawyer and searches vector laws and precedents separately from city rules", async () => {
    const embed = vi.fn(async () => [0.2, 0.3, 0.4]);
    const findLaws = vi.fn(async () => [{ id: "LAW-001", version: 1, title: "Orders", bodyEn: "Orders prevail.", score: 0.9 }]);
    const findRules = vi.fn(async () => [{ id: "RULE-001", version: 1, bodyEn: "Use the road.", score: 0.6 }]);
    const findPrecedents = vi.fn(async () => [{ id: "P1", summaryEn: "A final ruling.", score: 0.8 }]);
    const getRole = vi.fn(async (_companyId: string, agentId: string) => agentId === "lawyer" ? "lawyer" : "engineer");
    const search = createLawSearch({ getRole, embed, findLaws, findRules, findPrecedents });
    await expect(search({ companyId: "c1", agentId: "other", query: "Can I issue a fine?" })).rejects.toThrow(/lawyer/i);
    expect(embed).not.toHaveBeenCalled();
    const result = await search({ companyId: "c1", agentId: "lawyer", query: "Can I issue a fine?" });
    expect(result).toEqual({ laws: await findLaws.mock.results[0]!.value, cityRules: await findRules.mock.results[0]!.value, precedents: await findPrecedents.mock.results[0]!.value });
    expect(findLaws).toHaveBeenCalledWith("c1", [0.2, 0.3, 0.4], 5);
    expect(findRules).toHaveBeenCalledWith("c1", "Can I issue a fine?", 5);
    expect(findPrecedents).toHaveBeenCalledWith("c1", [0.2, 0.3, 0.4], 5);
  });

  it("rejects malformed or empty query embeddings before contacting a corpus", async () => {
    const findLaws = vi.fn(async () => []);
    const search = createLawSearch({ getRole: async () => "lawyer", embed: async () => [Number.NaN], findLaws, findRules: async () => [], findPrecedents: async () => [] });
    await expect(search({ companyId: "c1", agentId: "a1", query: "fine" })).rejects.toThrow(/embedding/i);
    expect(findLaws).not.toHaveBeenCalled();
  });

  it("does not accept a misleading role containing the word lawyer", async () => {
    const embed = vi.fn(async () => [0.2]);
    const search = createLawSearch({ getRole: async () => "not lawyer", embed, findLaws: async () => [], findRules: async () => [], findPrecedents: async () => [] });
    await expect(search({ companyId: "c1", agentId: "a1", query: "fine" })).rejects.toThrow(/lawyer/i);
    expect(embed).not.toHaveBeenCalled();
  });
});
