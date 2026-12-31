/**
 * AGE-8473. A stalled leaf can hold up dozens of tasks without anyone seeing it.
 * Pure helpers: count the open issues that transitively depend on a leaf and
 * decide the priority the leaf should have.
 */
export const STALLED_BLOCKER_IMPACT_THRESHOLD = 5;

export type BlockEdge = { blockerId: string; dependentId: string };

/** Number of distinct issues reachable from `rootId` following blocker -> dependent edges (root excluded, cycle safe). */
export function countTransitiveDependents(edges: BlockEdge[], rootId: string): number {
  const next = new Map<string, string[]>();
  for (const e of edges) {
    const list = next.get(e.blockerId);
    if (list) list.push(e.dependentId);
    else next.set(e.blockerId, [e.dependentId]);
  }
  const seen = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length > 0) {
    for (const dep of next.get(stack.pop()!) ?? []) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      stack.push(dep);
    }
  }
  return seen.size - 1;
}

/** Returns the raised priority, or null when no change is needed. */
export function escalatedPriorityForImpact(current: string, dependents: number): string | null {
  if (dependents < STALLED_BLOCKER_IMPACT_THRESHOLD) return null;
  return current === "low" || current === "medium" ? "high" : null;
}
