import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { mcpGatewayProtocolRoutes } from "../routes/tool-gateway.js";
import type { ToolGatewayService } from "../services/tool-gateway.js";

describe("plugin results over MCP", () => {
  it.each([
    { name: "leggi_valutazioni", data: [{ id: "v1", task: "AGE-7557" }] },
    { name: "registra_valutazione", data: { id: "v1", task: "AGE-7557" } },
  ])("returns a record as structuredContent for $name", async ({ name, data }) => {
    const gateway = {
      executeTool: async () => ({
        result: {
          pluginId: "agenzia.registro-valutazioni",
          toolName: name,
          result: { content: JSON.stringify(data), data },
        },
      }),
    } as unknown as ToolGatewayService;
    const app = express();
    app.use(express.json());
    app.use(mcpGatewayProtocolRoutes(gateway));

    const response = await request(app)
      .post("/mcp/gateways/test")
      .set("authorization", "Bearer test")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { task: "AGE-7557" } } })
      .expect(200);

    expect(response.body.result.structuredContent).toEqual({
      pluginId: "agenzia.registro-valutazioni",
      toolName: name,
      result: { content: JSON.stringify(data), data },
    });
    expect(Array.isArray(response.body.result.structuredContent)).toBe(false);
    expect(response.body.result.isError).toBe(false);
  });

  it("preserves structured data from a non-plugin gateway tool", async () => {
    const gateway = { executeTool: async () => ({ result: { content: "ok", data: { value: 1 } } }) } as unknown as ToolGatewayService;
    const app = express();
    app.use(express.json());
    app.use(mcpGatewayProtocolRoutes(gateway));

    const response = await request(app)
      .post("/mcp/gateways/test")
      .set("authorization", "Bearer test")
      .send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "other:read", arguments: {} } })
      .expect(200);

    expect(response.body.result.structuredContent).toEqual({ value: 1 });
  });

  it("wraps an array result because MCP structuredContent requires an object", async () => {
    const gateway = { executeTool: async () => ({ result: ["item"] }) } as unknown as ToolGatewayService;
    const app = express();
    app.use(express.json());
    app.use(mcpGatewayProtocolRoutes(gateway));

    const response = await request(app)
      .post("/mcp/gateways/test")
      .set("authorization", "Bearer test")
      .send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "other:read", arguments: {} } })
      .expect(200);

    expect(response.body.result.structuredContent).toEqual({ result: ["item"] });
  });
});
