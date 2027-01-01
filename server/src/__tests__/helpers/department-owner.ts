import { randomUUID } from "node:crypto";
import { agents, type Db } from "@paperclipai/db";

/**
 * Open work (todo, in_progress, blocked, in_review) always needs an active
 * owner (AGE-8474). Fixtures that create open work without an explicit
 * assignee seed this active top-level CEO so the fallback owner resolution
 * finds a reachable department owner instead of rejecting the write.
 */
export async function seedDepartmentOwner(
  db: Pick<Db, "insert">,
  companyId: string,
  overrides: Partial<typeof agents.$inferInsert> = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  await db.insert(agents).values({
    companyId,
    name: "Department owner",
    role: "ceo",
    status: "idle",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
    ...overrides,
    id,
  });
  return id;
}
