import type { Db } from "@paperclipai/db";

// Stub for the red run: the real module comes with the patch.
export function providerNeverStarted(_run: unknown): boolean { return false; }
export async function listExecutionHolds(_db: Db, _companyId: string, _issueId: string): Promise<Array<{ id: string }>> { return []; }
export function recoveryGapsService(_db: Db, _deps: unknown) {
  return { reconcile: async (_opts: Record<string, unknown> = {}) => ({ checked: 0, released: 0, escalated: 0, owned: 0, reowned: 0, closed: 0 }) };
}
