import { describe, expect, it, vi } from "vitest";
import { createClipcityLegalEmbedder } from "./clipcity-law-embedding.js";

const vector = () => Array.from({ length: 1536 }, (_, index) => index / 1536);

describe("T073 legal embedding provider", () => {
  it("uses the same configured model and dimension for corpus and queries", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _request?: RequestInit) => Response.json({ model: "text-embedding-3-small", data: [{ embedding: vector(), index: 0 }] }));
    const embed = createClipcityLegalEmbedder({ apiKey: "test-key", model: "text-embedding-3-small", fetcher });
    expect(await embed("final judgment")).toHaveLength(1536);
    const [, request] = fetcher.mock.calls[0]!;
    expect(JSON.parse(request!.body as string)).toEqual({ model: "text-embedding-3-small", input: "final judgment", dimensions: 1536, encoding_format: "float" });
    expect(request!.headers).toMatchObject({ Authorization: "Bearer test-key" });
  });

  it("rejects a response from another model or with a wrong vector dimension", async () => {
    const wrongModel = createClipcityLegalEmbedder({ apiKey: "test-key", model: "chosen", fetcher: async () => Response.json({ model: "other", data: [{ embedding: vector() }] }) });
    await expect(wrongModel("fine")).rejects.toThrow(/response/);
    const wrongSize = createClipcityLegalEmbedder({ apiKey: "test-key", model: "chosen", fetcher: async () => Response.json({ model: "chosen", data: [{ embedding: [0.1] }] }) });
    await expect(wrongSize("fine")).rejects.toThrow(/1536/);
  });
});
