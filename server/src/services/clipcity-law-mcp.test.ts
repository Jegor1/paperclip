import { describe, expect, it, vi } from "vitest";
import { lawSearchToolDefinitions, runLawSearchTool } from "./clipcity-law-mcp.js";

describe("T073 law_search MCP", () => {
  it("lists law_search only for an active lawyer", () => {
    expect(lawSearchToolDefinitions("lawyer").map((tool) => tool.name)).toEqual(["law_search"]);
    expect(lawSearchToolDefinitions("engineer")).toEqual([]);
    expect(lawSearchToolDefinitions(null)).toEqual([]);
  });

  it("rejects unauthorized calls before seeding or embedding", async () => {
    const seed = vi.fn();
    const search = vi.fn();
    await expect(runLawSearchTool({ role: "engineer", companyId: "c1", agentId: "a1", args: { query: "fine" }, seed, search })).rejects.toThrow(/lawyer/i);
    expect(seed).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it("seeds the company corpus and returns distinct laws, rules and final precedents", async () => {
    const result = { laws: [{ id: "law" }], cityRules: [{ id: "rule" }], precedents: [{ id: "precedent" }] };
    const seed = vi.fn(async () => {});
    const search = vi.fn(async () => result);
    await expect(runLawSearchTool({ role: "lawyer", companyId: "c1", agentId: "a1", args: { query: "final fine" }, seed, search })).resolves.toEqual(result);
    expect(seed).toHaveBeenCalledWith("c1");
    expect(search).toHaveBeenCalledWith({ companyId: "c1", agentId: "a1", query: "final fine" });
  });
});
