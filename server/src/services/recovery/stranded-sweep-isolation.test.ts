import { randomUUID } from "node:crypto";
import { agents, companies, createDb, issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";

// AGE-10245: one candidate whose recovery throws (production: HttpError 422
// "Execution workspace must belong to the selected project") must not stop the
// sweep for the candidates after it.
const failingIssueIds = new Set<string>();
vi.mock("../execution-blocker.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../execution-blocker.js")>();
  return {
    ...actual,
    getExecutionBlocker: async (...args: Parameters<typeof actual.getExecutionBlocker>) => {
      if (failingIssueIds.has(args[2] as string)) {
        throw new Error("Execution workspace must belong to the selected project");
      }
      return actual.getExecutionBlocker(...args);
    },
  };
});

const { recoveryService } = await import("./service.js");

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("stranded assigned issue sweep isolation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("recovery-sweep-isolation-");
    db = createDb(database.connectionString);
  });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("keeps recovering later candidates when one candidate throws", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Sweep isolation",
      issuePrefix: `SI${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const [agent] = await db.insert(agents).values({
      companyId,
      name: "Coder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }).returning();
    const older = new Date(Date.now() - 60 * 60_000);
    const newer = new Date(Date.now() - 30 * 60_000);
    const [broken] = await db.insert(issues).values({
      companyId,
      title: "Broken candidate",
      status: "todo",
      assigneeAgentId: agent.id,
      createdAt: older,
      updatedAt: older,
    }).returning();
    const [healthy] = await db.insert(issues).values({
      companyId,
      title: "Healthy candidate after the broken one",
      status: "todo",
      assigneeAgentId: agent.id,
      createdAt: newer,
      updatedAt: newer,
    }).returning();
    failingIssueIds.add(broken.id);

    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    const result = await recoveryService(db, { enqueueWakeup })
      .reconcileStrandedAssignedIssues({ issueIds: [broken.id, healthy.id] });

    expect(result.skippedByReason.reconcile_failed).toBe(1);
    expect(result.issueIds).not.toContain(broken.id);
    const wokenIssueIds = enqueueWakeup.mock.calls.map((call) => {
      const opts = (call as unknown[])[1] as { payload?: { issueId?: string } } | undefined;
      return opts?.payload?.issueId;
    });
    expect(wokenIssueIds).toContain(healthy.id);
    expect(wokenIssueIds).not.toContain(broken.id);
  });
});
