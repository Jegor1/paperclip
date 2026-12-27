import express from "express";
import request from "supertest";
import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  role: "lawyer" as string | null,
  seed: vi.fn(async (_companyId: string) => {}),
  search: vi.fn(async () => ({ laws: [{ id: "law" }], cityRules: [{ id: "rule" }], precedents: [{ id: "precedent" }] })),
}));

vi.mock("../services/project-tool-context.js", () => ({ projectToolContext: async () => ({ run: { companyId: "c1", agentId: "a1" }, issue: { workMode: "standard" } }) }));
vi.mock("../services/project-tools.js", () => ({ projectToolDefinitions: () => [], callProjectTool: vi.fn() }));
vi.mock("../services/clipcity-law-repository.js", () => ({
  clipcityLawRole: async () => mocks.role,
  clipcityLawSearch: () => mocks.search,
  seedClipcityLegalCorpus: mocks.seed,
}));
vi.mock("../services/clipcity-law-embedding.js", () => ({ createClipcityLegalEmbedder: () => async () => [] }));
vi.mock("./authz.js", () => ({ assertCompanyAccess: () => {} }));

import { projectToolRoutes } from "./project-tools.js";

const app = express();
app.use(express.json());
app.use(projectToolRoutes({} as Db));

beforeEach(() => { mocks.role = "lawyer"; mocks.seed.mockClear(); mocks.search.mockClear(); });

describe("T073 MCP endpoint", () => {
  it("lists and executes law_search with separate law, city-rule, and precedent results", async () => {
    const listed = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.status).toBe(200);
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["law_search"]);
    const called = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "law_search", arguments: { query: "fine" } } });
    expect(called.status).toBe(200);
    expect(called.body.result.structuredContent).toEqual({ laws: [{ id: "law" }], cityRules: [{ id: "rule" }], precedents: [{ id: "precedent" }] });
    expect(mocks.seed).toHaveBeenCalledWith({}, "c1", expect.any(Function));
    expect(mocks.search).toHaveBeenCalledWith({ companyId: "c1", agentId: "a1", query: "fine" });
  });

  it("hides and rejects law_search for a non-lawyer", async () => {
    mocks.role = "engineer";
    const listed = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.body.result.tools).toEqual([]);
    const called = await request(app).post("/mcp/project-tools").send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "law_search", arguments: { query: "fine" } } });
    expect(called.body.result.isError).toBe(true);
    expect(mocks.seed).not.toHaveBeenCalled();
  });
});
