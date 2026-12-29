import express from "express";
import request from "supertest";
import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  inCity: true,
  role: "lawyer" as string | null,
  seed: vi.fn(async (_companyId: string) => {}),
  search: vi.fn(async () => ({ laws: [{ id: "law" }], cityRules: [{ id: "rule" }], precedents: [{ id: "precedent" }] })),
  settle: vi.fn(async () => {}),
}));

vi.mock("../services/project-tool-context.js", () => ({ projectToolContext: async () => ({ run: { companyId: "c1", agentId: "a1" }, issue: { workMode: "standard", createdByAgentId: "r1" } }) }));
vi.mock("../services/project-tools.js", () => ({ projectToolDefinitions: () => [], callProjectTool: vi.fn() }));
vi.mock("../services/clipcity-law-repository.js", () => ({
  clipcityLawRole: async () => mocks.role,
  clipcityLawSearch: () => mocks.search,
  seedClipcityLegalCorpus: mocks.seed,
}));
vi.mock("../services/clipcity-law-embedding.js", () => ({ createClipcityLegalEmbedder: () => async () => [] }));
vi.mock("../services/clipcity-law-payment.js", () => ({ settleClipcityLawSearch: () => mocks.settle }));
vi.mock("../services/clipcity-project.js", () => ({ isClipcityProject: async () => mocks.inCity }));
vi.mock("./authz.js", () => ({ assertCompanyAccess: () => {} }));

import { projectToolRoutes } from "./project-tools.js";

const app = express();
app.use(express.json());
app.use(projectToolRoutes({} as Db));

beforeEach(() => { mocks.role = "lawyer"; mocks.inCity = true; mocks.seed.mockClear(); mocks.search.mockClear(); mocks.settle.mockReset(); mocks.settle.mockResolvedValue(undefined); });

describe("T073 MCP endpoint", () => {
  it("lists and executes law_search with separate law, city-rule, and precedent results", async () => {
    const listed = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.status).toBe(200);
    // accanto ci sono gli strumenti dell'economia (AGE-11822), offerti a tutti i ruoli
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toContain("law_search");
    const called = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "law_search", arguments: { query: "fine" } } });
    expect(called.status).toBe(200);
    expect(called.body.result.structuredContent).toEqual({ laws: [{ id: "law" }], cityRules: [{ id: "rule" }], precedents: [{ id: "precedent" }] });
    expect(mocks.seed).toHaveBeenCalledWith({}, "c1", expect.any(Function));
    expect(mocks.search).toHaveBeenCalledWith({ companyId: "c1", agentId: "a1", query: "fine" });
    expect(mocks.settle).toHaveBeenCalledWith({ companyId: "c1", lawyerAgentId: "a1", requesterAgentId: "r1", query: "fine" });
  });

  it("refuses to disclose search results if the charge is rejected", async () => {
    mocks.settle.mockRejectedValueOnce(new Error("Insufficient coins; proceed at your own responsibility"));
    const called = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "law_search", arguments: { query: "fine" } } });
    expect(called.body.result.isError).toBe(true);
    expect(called.body.result.content[0].text).toMatch(/proceed at your own responsibility/);
    expect(called.body.result.structuredContent).toBeUndefined();
  });

  it("hides and rejects law_search for a non-lawyer", async () => {
    mocks.role = "engineer";
    const listed = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).not.toContain("law_search");
    const called = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "law_search", arguments: { query: "fine" } } });
    expect(called.body.result.isError).toBe(true);
    expect(mocks.seed).not.toHaveBeenCalled();
  });

  it("outside a ClipCity project offers neither law_search nor the economy tools", async () => {
    mocks.inCity = false;
    const listed = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.body.result.tools).toEqual([]);
    for (const name of ["law_search", "buy", "statement"]) {
      const called = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } });
      expect(called.body.result.isError, name).toBe(true);
    }
    expect(mocks.seed).not.toHaveBeenCalled();
  });
});
