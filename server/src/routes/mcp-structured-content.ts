// MCP: `structuredContent`, quando c'è, deve essere un oggetto JSON (spec 2025-06-18). I client che validano lo schema
// del risultato (SDK MCP di Claude Code) rifiutano null, array e valori semplici: senza questo il risultato di ogni
// strumento senza dati strutturati fallisce con «malformed result» (AGE-9188).
export function mcpStructuredContent(value: unknown): { structuredContent?: Record<string, unknown> } {
  if (value === null || value === undefined) return {};
  if (typeof value === "object" && !Array.isArray(value)) return { structuredContent: value as Record<string, unknown> };
  return { structuredContent: { result: value } };
}
