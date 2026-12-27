import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { reconcileErroredAgentStatuses } from "./agent-status.js";

const support = await getEmbeddedPostgresTestSupport();
const d = support.supported ? describe : describe.skip;

d("reconcileErroredAgentStatuses", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-status-"); db = createDb(tempDb.connectionString); }, 20_000);
  afterAll(async () => { await tempDb?.cleanup(); });

  async function agentInError(companyId: string) {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name: "A", role: "engineer", status: "error", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {}, errorReason: "boom" });
    return id;
  }

  it("clears error when a scheduled_retry run is pending, keeps it otherwise", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "C", issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    const withRetry = await agentInError(companyId);
    const without = await agentInError(companyId);
    await db.insert(heartbeatRuns).values({ companyId, agentId: withRetry, status: "scheduled_retry", scheduledRetryAt: new Date() });
    const result = await reconcileErroredAgentStatuses(db);
    expect(result.cleared).toBe(1);
    const [a] = await db.select({ status: agents.status, errorReason: agents.errorReason }).from(agents).where(eq(agents.id, withRetry));
    expect(a).toEqual({ status: "idle", errorReason: null });
    const [b] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, without));
    expect(b!.status).toBe("error");
  });
});
