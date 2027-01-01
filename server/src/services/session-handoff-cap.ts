/** AGE-5957: with the agent option `compactWake` the rotation summary is cut once, here at the source (not again in the adapter). */
export const COMPACT_SESSION_HANDOFF_CHARS = 300;

export function capSessionHandoffForCompactWake<T extends string | null>(markdown: T, compact: boolean): T | string {
  if (!markdown) return markdown;
  if (!compact || markdown.length <= COMPACT_SESSION_HANDOFF_CHARS) return markdown;
  return `${markdown.slice(0, COMPACT_SESSION_HANDOFF_CHARS)}\n[session summary truncated; pc.commenti for the full history]`;
}
