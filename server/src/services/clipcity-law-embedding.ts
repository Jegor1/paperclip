import { assertLegalEmbedding, LEGAL_EMBEDDING_DIMENSIONS } from "./clipcity-law-repository.js";

/** Use one model for both corpus rows and queries; a model change requires reindexing. */
export function createClipcityLegalEmbedder(options: {
  apiKey?: string;
  model?: string;
  endpoint?: string;
  fetcher?: typeof fetch;
} = {}) {
  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
  const model = options.model ?? process.env.CLIPCITY_LEGAL_EMBEDDING_MODEL;
  const endpoint = options.endpoint ?? "https://api.openai.com/v1/embeddings";
  const fetcher = options.fetcher ?? fetch;
  return async (input: string): Promise<number[]> => {
    if (!apiKey || !model) throw new Error("ClipCity legal embedding provider is not configured");
    if (!input.trim()) throw new TypeError("embedding input is empty");
    const response = await fetcher(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, input, dimensions: LEGAL_EMBEDDING_DIMENSIONS, encoding_format: "float" }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Legal embedding provider returned HTTP ${response.status}`);
    const payload: unknown = await response.json();
    const value = payload as { model?: unknown; data?: { embedding?: unknown }[] };
    if (value.model !== model || !Array.isArray(value.data) || value.data.length !== 1 || !Array.isArray(value.data[0]?.embedding)) {
      throw new TypeError("invalid legal embedding provider response");
    }
    const vector = value.data[0].embedding as number[];
    assertLegalEmbedding(vector);
    return vector;
  };
}
