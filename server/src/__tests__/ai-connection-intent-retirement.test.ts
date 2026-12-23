import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents, authUsers, companies, companyMemberships, connectionIntentDeliveries, createDb, heartbeatRuns,
  issueThreadInteractions, issues,
} from "@paperclipai/db";
import {
  retireAiConnectionIntentsAfterSuccessfulRun, satisfiedConnectionIntentService,
} from "../services/satisfied-connection-intents.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// Fast canonical coverage for AI connection requests retired after a
// successful run (run-completion.ts) and on the maintenance sweep. Restored
// from the agency tests (35dcf9553, 720cc0730) that were dropped with the
// slow satisfied-connection-intents soak suite.
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("AI connection request retirement", () => {
  let db!: ReturnType<typeof createDb>;
  let temp!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-ai-connection-retirement-");
    db = createDb(temp.connectionString);
    await db.insert(authUsers).values({ id: "connection-owner", name: "Owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
  }, 20_000);
  beforeEach(async () => { await db.execute(sql`truncate table companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temp?.cleanup(); });

  const aiPayload = (agentId: string, serviceSlug: string) => ({ version: 1 as const, purpose: "ai" as const,
    serviceSlug, serviceName: serviceSlug, requestingAgentId: agentId, requestingAgentName: "Agent", phase: "requested" as const });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Connections", issuePrefix: "CON", defaultResponsibleUserId: "connection-owner" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "connection-owner", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Assignee", role: "engineer", adapterType: "claude_local", status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Use Claude", status: "in_review", assigneeAgentId: agentId, responsibleUserId: "connection-owner" });
    const [intent] = await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "connection_intent", status: "pending", addresseeUserId: "connection-owner",
      requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only", payload: aiPayload(agentId, "anthropic"), createdAt: new Date("2026-01-01") }).returning();
    return { companyId, agentId, issueId, intent: intent! };
  }

  async function succeededRun(f: Awaited<ReturnType<typeof seed>>, provider = "anthropic", status: "succeeded" | "failed" = "succeeded") {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      status, runtimeMode: "legacy", createdAt: new Date("2026-06-01"), finishedAt: new Date("2026-06-01"), usageJson: { provider } }).returning();
    return run!;
  }

  it("retires only older AI requests for the successful run's agent and provider", async () => {
    const f = await seed();
    const [otherAgent] = await db.insert(agents).values({ companyId: f.companyId, name: "Other", adapterType: "claude_local" }).returning();
    const [otherProvider] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "connection_intent",
      status: "pending", payload: aiPayload(f.agentId, "openai"), createdAt: new Date("2026-01-01") }).returning();
    const [otherOwner] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "connection_intent",
      status: "pending", payload: aiPayload(otherAgent!.id, "anthropic"), createdAt: new Date("2026-01-01") }).returning();
    const [later] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "connection_intent",
      status: "pending", payload: aiPayload(f.agentId, "anthropic"), createdAt: new Date("2026-12-01") }).returning();
    const run = await succeededRun(f);

    expect(await retireAiConnectionIntentsAfterSuccessfulRun(db, run.id)).toBe(1);
    expect(await retireAiConnectionIntentsAfterSuccessfulRun(db, run.id)).toBe(0);
    const states = await db.select().from(issueThreadInteractions);
    expect(states.find(row => row.id === f.intent.id)).toMatchObject({ status: "expired", result: { outcome: "expired" }, resolvedByUserId: null });
    for (const id of [otherProvider!.id, otherOwner!.id, later!.id]) expect(states.find(row => row.id === id)?.status).toBe("pending");
  });

  it("notifies review and chat recovery once and leaves no connection delivery for a retired AI request", async () => {
    const f = await seed();
    const run = await succeededRun(f);
    const reviewNotified = vi.fn();
    const chatNotified = vi.fn();
    const stopReview = subscribeDeliveryWork(db, DELIVERY_QUEUES.nativeReviewResponse, reviewNotified);
    const stopChat = subscribeDeliveryWork(db, DELIVERY_QUEUES.chatTerminalConfirmations, chatNotified);
    try {
      expect(await retireAiConnectionIntentsAfterSuccessfulRun(db, run.id)).toBe(1);
      expect(reviewNotified).toHaveBeenCalledOnce();
      expect(chatNotified).toHaveBeenCalledOnce();
    } finally { stopReview(); stopChat(); }
    expect(await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.interactionId, f.intent.id))).toHaveLength(0);
  });

  it("does not retire AI requests from failed runs or unknown providers", async () => {
    const f = await seed();
    const runs = [await succeededRun(f, "anthropic", "failed"), await succeededRun(f, "unknown")];
    for (const run of runs) expect(await retireAiConnectionIntentsAfterSuccessfulRun(db, run.id)).toBe(0);
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.intent.id)))[0]?.status).toBe("pending");
  });

  it("reconciles historical AI requests on the existing connection maintenance sweep", async () => {
    const f = await seed();
    await succeededRun(f);
    await satisfiedConnectionIntentService(db).sweepPending();
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.intent.id)))[0]?.status).toBe("expired");
  });
});
