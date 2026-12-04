import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { agents, approvals, companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { approvalListCondition } from "../lib/board-approval-queue.ts";
import { approvalRecords } from "../services/approvals.ts";
import { dashboardService } from "../services/dashboard.ts";
import { sidebarBadgeService } from "../services/sidebar-badges.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres board approval queue tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const allowAll = sql<boolean>`true`;

describeEmbeddedPostgres("board approval queue (AGE-6372)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-board-approval-queue-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(approvals);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const approverId = randomUUID();
    const requesterId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Coda", issuePrefix: "CODA" });
    await db.insert(agents).values([
      { id: approverId, companyId, name: "Controllore", role: "qa", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: requesterId, companyId, name: "Sviluppo", role: "engineer", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
    const base = { issueId: randomUUID(), issueIdentifier: "CODA-1", attuale: "- a", proposta: "- b", motivo: "perché" };
    const ids = {
      agentAddressed: randomUUID(),
      agentAddressedRevision: randomUUID(),
      agentAddressedDecided: randomUUID(),
      boardAddressed: randomUUID(),
      boardApproval: randomUUID(),
    };
    await db.insert(approvals).values([
      { id: ids.agentAddressed, companyId, type: "verification_change", status: "pending", requestedByAgentId: requesterId, payload: { ...base, approvatoreIndicato: { agentId: approverId, nome: "Controllore", vendor: ["openai"] } } },
      { id: ids.agentAddressedRevision, companyId, type: "verification_change", status: "revision_requested", requestedByAgentId: requesterId, payload: { ...base, approvatoreIndicato: { agentId: approverId, nome: "Controllore", vendor: ["openai"] } } },
      { id: ids.agentAddressedDecided, companyId, type: "verification_change", status: "approved", requestedByAgentId: requesterId, payload: { ...base, approvatoreIndicato: { agentId: approverId, nome: "Controllore", vendor: ["openai"] } } },
      { id: ids.boardAddressed, companyId, type: "verification_change", status: "pending", requestedByAgentId: requesterId, payload: { ...base, approvatoreIndicato: null } },
      { id: ids.boardApproval, companyId, type: "request_board_approval", status: "pending", requestedByAgentId: requesterId, payload: { title: "Vecchia richiesta" } },
    ]);
    return { companyId, ids };
  }

  it("board pending list excludes verification changes addressed to an agent", async () => {
    const { companyId, ids } = await seed();
    const rows = await approvalRecords(db).list(companyId, "pending", approvalListCondition({ type: "board" }, allowAll));
    expect(rows.map((row) => row.id).sort()).toEqual([ids.boardAddressed, ids.boardApproval].sort());
    expect(rows.filter((row) => row.type === "verification_change" && row.payload.approvatoreIndicato)).toHaveLength(0);
  });

  it("board full list keeps decided history but not open agent-addressed requests", async () => {
    const { companyId, ids } = await seed();
    const rows = await approvalRecords(db).list(companyId, undefined, approvalListCondition({ type: "board" }, allowAll));
    expect(rows.map((row) => row.id).sort()).toEqual([ids.agentAddressedDecided, ids.boardAddressed, ids.boardApproval].sort());
  });

  it("agent list still returns the request addressed to the approver", async () => {
    const { companyId, ids } = await seed();
    const rows = await approvalRecords(db).list(companyId, "pending", approvalListCondition({ type: "agent" }, allowAll));
    expect(rows.map((row) => row.id)).toContain(ids.agentAddressed);
  });

  it("dashboard and sidebar counts exclude agent-addressed verification changes", async () => {
    const { companyId } = await seed();
    const summary = await dashboardService(db).summary(companyId);
    expect(summary.pendingApprovals).toBe(2);
    const badges = await sidebarBadgeService(db).get(companyId);
    expect(badges.approvals).toBe(2);
  });
});
