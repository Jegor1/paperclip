import { describe, expect, it, vi } from "vitest";
import { lawSearchToolDefinitions, runLawSearchTool } from "./clipcity-law-mcp.js";

describe("T073 law_search MCP", () => {
  it("lists law_search only for an active lawyer", () => {
    expect(lawSearchToolDefinitions("lawyer", "standard").map((tool) => tool.name)).toEqual(["law_search"]);
    expect(lawSearchToolDefinitions("lawyer", "skill_test").map((tool) => tool.name)).toEqual(["law_search"]);
    expect(lawSearchToolDefinitions("lawyer", "ask")).toEqual([]);
    expect(lawSearchToolDefinitions("lawyer", "plan")).toEqual([]);
    expect(lawSearchToolDefinitions("engineer", "standard")).toEqual([]);
    expect(lawSearchToolDefinitions(null, "standard")).toEqual([]);
  });

  it("rejects unauthorized calls before seeding or embedding", async () => {
    const seed = vi.fn();
    const search = vi.fn();
    const settle = vi.fn();
    await expect(runLawSearchTool({ role: "engineer", companyId: "c1", agentId: "a1", requesterAgentId: "r1", args: { query: "fine" }, seed, search, settle })).rejects.toThrow(/lawyer/i);
    expect(seed).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("seeds the company corpus and returns distinct laws, rules and final precedents", async () => {
    const result = { laws: [{ id: "law" }], cityRules: [{ id: "rule" }], precedents: [{ id: "precedent" }] };
    const seed = vi.fn(async () => {});
    const search = vi.fn(async () => result);
    const settle = vi.fn(async () => {});
    await expect(runLawSearchTool({ role: "lawyer", companyId: "c1", agentId: "a1", requesterAgentId: "r1", args: { query: "final fine" }, seed, search, settle })).resolves.toEqual(result);
    expect(seed).toHaveBeenCalledWith("c1");
    expect(search).toHaveBeenCalledWith({ companyId: "c1", agentId: "a1", query: "final fine" });
    expect(settle).toHaveBeenCalledWith({ companyId: "c1", lawyerAgentId: "a1", requesterAgentId: "r1", query: "final fine" });
    expect(search.mock.invocationCallOrder[0]).toBeLessThan(settle.mock.invocationCallOrder[0]!);
  });

  it("does not return search results when payment is refused", async () => {
    const seed = vi.fn(async () => {});
    const search = vi.fn(async () => ({ laws: [{ id: "law" }] }));
    const settle = vi.fn(async () => { throw new Error("proceed at your own responsibility"); });
    await expect(runLawSearchTool({ role: "lawyer", companyId: "c1", agentId: "a1", requesterAgentId: "r1", args: { query: "fine" }, seed, search, settle })).rejects.toThrow(/proceed at your own responsibility/);
  });
});
