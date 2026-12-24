import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_input?: unknown) => ({
    exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Resumed after the escalation.", provider: "test", model: "test-model",
  })),
);
vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { escalationRecoveryService } from "../services/recovery/escalation-recovery.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("recovery gaps wiring", () => {
  it("runs in the periodic pass and at startup, each time with a catch", () => {
    const source = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");
    expect(source.match(/heartbeat\.reconcileRecoveryGaps\(\)\.catch/g) ?? []).toHaveLength(2);
  });
});

describe("escalation recovery wiring", () => {
  it("runs in the periodic pass and at startup, each time with a catch", () => {
    const source = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");
    const calls = source.match(/heartbeat\.reconcileEscalationBlockedIssues\(\)\.catch/g) ?? [];
    expect(calls).toHaveLength(2);
  });
});

describeEmbeddedPostgres("escalation recovery with the real wake queue", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-escalation-recovery-heartbeat-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(async () => { await heartbeatService(db).drainActiveRunExecutions(); });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seedBlocked(blockedAgo = 60 * 60_000) {
    const companyId = randomUUID(); const agentId = randomUUID(); const issueId = randomUUID();
    const prefix = `EH${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Esc Wake Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    const responsibleUserId = randomUUID();
    await db.insert(authUsers).values({ id: responsibleUserId, name: "Recovery operator", email: `${responsibleUserId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: responsibleUserId, status: "active", membershipRole: "owner" });
    await db.update(companies).set({ defaultResponsibleUserId: responsibleUserId }).where(eq(companies.id, companyId));
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Bloccato", status: "blocked", priority: "medium", assigneeAgentId: agentId, issueNumber: 1, identifier: `${prefix}-1` });
    await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue", ownerType: "board", returnOwnerAgentId: agentId, previousOwnerAgentId: agentId,
      cause: "stranded_assigned_issue", fingerprint: `esc:${issueId}`, evidence: { previousStatus: "todo" }, nextAction: "Board operator", wakePolicy: { type: "board_escalation" },
    });
    const at = new Date(Date.now() - blockedAgo);
    await db.insert(issueComments).values({ companyId, issueId, authorType: "system", createdAt: at, updatedAt: at,
      body: "Paperclip automatically retried dispatch for this assigned `todo` issue after a lost wake/run, but it still has no live execution path." } as never);
    return { companyId, agentId, issueId };
  }

  it("the real wake queue accepts the wake and starts the original assignee on the task", async () => {
    const f = await seedBlocked();
    const heartbeat = heartbeatService(db);
    const result = await escalationRecoveryService(db, { enqueueWakeup: heartbeat.wakeup }).reconcile({ env: {} });
    await heartbeat.drainActiveRunExecutions();
    expect(result.restored).toBe(1);
    const wake = (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).find((row) => row.reason === "escalation_recovered");
    expect(wake, JSON.stringify(wake)).toMatchObject({ agentId: f.agentId, idempotencyKey: `escalation_recovered:${f.issueId}:0` });
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
    const run = runs.find((r) => r.id === wake?.runId);
    expect(run, JSON.stringify(runs.map((r) => [r.status, r.errorCode]))).toBeTruthy();
    expect(run!.contextSnapshot).toMatchObject({ issueId: f.issueId, wakeReason: "escalation_recovered" });
    expect(mockAdapterExecute, JSON.stringify([run!.status, run!.errorCode, run!.error])).toHaveBeenCalled();
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue!.status).not.toBe("blocked");
    expect(issue!.assigneeAgentId).toBe(f.agentId);
  }, 60_000);

  it("the heartbeat service exposes one reconciler that supports the dry run", async () => {
    await seedBlocked();
    const heartbeat = heartbeatService(db);
    const result = await heartbeat.reconcileEscalationBlockedIssues({ dryRun: true, env: {} });
    expect(result.dryRun?.ready).toBeGreaterThanOrEqual(1);
    expect(result.restored).toBe(0);
  });
});
