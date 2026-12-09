import { describe, expect, it } from "vitest";
import { mcpStructuredContent } from "../routes/mcp-structured-content.js";

describe("mcpStructuredContent", () => {
  it("omette il campo quando il valore manca o è null", () => {
    expect(mcpStructuredContent(null)).toEqual({});
    expect(mcpStructuredContent(undefined)).toEqual({});
    expect("structuredContent" in mcpStructuredContent(null)).toBe(false);
  });
  it("passa gli oggetti così come sono", () => {
    expect(mcpStructuredContent({ a: 1 })).toEqual({ structuredContent: { a: 1 } });
  });
  it("avvolge array e valori semplici in un oggetto", () => {
    expect(mcpStructuredContent([1, 2])).toEqual({ structuredContent: { result: [1, 2] } });
    expect(mcpStructuredContent("ok")).toEqual({ structuredContent: { result: "ok" } });
  });
});
