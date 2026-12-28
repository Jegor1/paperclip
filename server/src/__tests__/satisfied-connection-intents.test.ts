import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, connectionGrants, connectionIntentDeliveries, createDb, heartbeatRuns, issueThreadInteractions, issues, toolApplications, toolCatalogEntries, toolConnectionInstalls, toolConnections, toolProfileBindings, toolProfiles } from "@paperclipai/db";
import { satisfiedConnectionIntentService, retireAiConnectionIntentsAfterSuccessfulRun } from "../services/satisfied-connection-intents.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";

// Upstream pruned the broad suite (#22831); only our AI-request retirement cases remain.
const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_SATISFIED_CONNECTION_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("already available connection requests", () => {
  let db!: ReturnType<typeof createDb>;
  let temp!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    if (!externalUrl) temp = await startEmbeddedPostgresTestDatabase("paperclip-satisfied-connections-");
    db = createDb(externalUrl ?? temp.connectionString);
    await db.insert(authUsers).values({ id: "connection-owner", name: "Owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
  }, 20_000);
  beforeEach(async () => { await db.execute(sql`truncate table companies cascade`); });
  afterAll(async () => { await db.$client.end({ timeout: 1 }); await temp?.cleanup(); });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Connections", issuePrefix: "CON", defaultResponsibleUserId: "connection-owner" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "connection-owner", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Assignee", role: "engineer", adapterType: "claude_local", status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    const [task] = await db.insert(issues).values({ id: issueId, companyId, title: "Use Sentry", status: "in_review", assigneeAgentId: agentId, responsibleUserId: "connection-owner" }).returning();
    const [intent] = await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "connection_intent", status: "pending", addresseeUserId: "connection-owner",
      requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only", payload: { version: 1, serviceSlug: "sentry", serviceName: "Sentry", requestingAgentId: agentId, requestingAgentName: "Assignee", phase: "requested" } }).returning();
    const [app] = await db.insert(toolApplications).values({ companyId, applicationKey: "sentry", name: "Sentry", type: "mcp_http", status: "active", metadata: { sourceTemplateKey: "sentry" } }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: app!.id, name: "Existing Sentry", uid: "sentry", transport: "mcp_remote", authKind: "api_key", credentialPolicy: "per_user", status: "active", enabled: true, healthStatus: "ok", config: { sourceTemplateKey: "sentry" } }).returning();
    const [grant] = await db.insert(connectionGrants).values({ companyId, connectionId: connection!.id, kind: "user", subjectUserId: "connection-owner", status: "active" }).returning();
    await db.insert(toolConnectionInstalls).values({ companyId, connectionId: connection!.id, targetType: "agent", targetId: agentId });
    const [tool] = await db.insert(toolCatalogEntries).values({ companyId, connectionId: connection!.id, toolName: "sentry-read", name: "sentry-read", versionHash: "v1", status: "active", entryKind: "tool" }).returning();
    const [profile] = await db.insert(toolProfiles).values({ companyId, profileKey: "reads", name: "Reads", defaultAction: "allow", status: "active" }).returning();
    await db.insert(toolProfileBindings).values({ companyId, profileId: profile!.id, targetType: "agent", targetId: agentId });
    return { companyId, agentId, issueId, task: task!, intent: intent!, connection: connection!, grant: grant!, tool: tool!, profile: profile! };
  }
  it("retires only older AI requests for the successful run's agent and provider", async () => {
    const f = await seed();
    const [otherAgent] = await db.insert(agents).values({ companyId: f.companyId, name: "Other", adapterType: "claude_local" }).returning();
    const aiPayload = (agentId: string, serviceSlug: string) => ({ version: 1 as const, purpose: "ai" as const,
      serviceSlug, serviceName: serviceSlug, requestingAgentId: agentId, requestingAgentName: "Agent", phase: "requested" as const });
    await db.update(issueThreadInteractions).set({ payload: aiPayload(f.agentId, "anthropic"), createdAt: new Date("2026-01-01") });
    const [otherProvider] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "connection_intent",
      status: "pending", payload: aiPayload(f.agentId, "openai"), createdAt: new Date("2026-01-01") }).returning();
    const [otherOwner] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "connection_intent",
      status: "pending", payload: aiPayload(otherAgent.id, "anthropic"), createdAt: new Date("2026-01-01") }).returning();
    const [later] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "connection_intent",
      status: "pending", payload: aiPayload(f.agentId, "anthropic"), createdAt: new Date("2026-12-01") }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      status: "succeeded", runtimeMode: "legacy", createdAt: new Date("2026-06-01"), finishedAt: new Date("2026-06-01"), usageJson: { provider: "anthropic" } }).returning();

    const reviewNotified = vi.fn();
    const chatNotified = vi.fn();
    const stopReview = subscribeDeliveryWork(db, DELIVERY_QUEUES.nativeReviewResponse, reviewNotified);
    const stopChat = subscribeDeliveryWork(db, DELIVERY_QUEUES.chatTerminalConfirmations, chatNotified);
    try {
      expect(await retireAiConnectionIntentsAfterSuccessfulRun(db, run.id)).toBe(1);
      expect(reviewNotified).toHaveBeenCalledOnce();
      expect(chatNotified).toHaveBeenCalledOnce();
    } finally { stopReview(); stopChat(); }
    expect(await retireAiConnectionIntentsAfterSuccessfulRun(db, run.id)).toBe(0);
    const states = await db.select().from(issueThreadInteractions);
    expect(states.find(row => row.id === f.intent.id)).toMatchObject({ status: "expired", result: { outcome: "expired" }, resolvedByUserId: null });
    for (const id of [otherProvider.id, otherOwner.id, later.id]) expect(states.find(row => row.id === id)?.status).toBe("pending");
    expect(await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.interactionId, f.intent.id))).toHaveLength(0);
  });

  it("does not retire AI requests from failed runs or unknown providers", async () => {
    const f = await seed();
    await db.update(issueThreadInteractions).set({ payload: { version: 1, purpose: "ai", serviceSlug: "anthropic", serviceName: "Anthropic",
      requestingAgentId: f.agentId, requestingAgentName: "Assignee", phase: "requested" }, createdAt: new Date("2026-01-01") });
    const runs = await db.insert(heartbeatRuns).values(["failed", "succeeded"].map((status) => ({ companyId: f.companyId,
      agentId: f.agentId, issueId: f.issueId, status: status as "failed" | "succeeded", runtimeMode: "legacy" as const,
      createdAt: new Date("2026-06-01"), finishedAt: new Date("2026-06-01"), usageJson: { provider: status === "failed" ? "anthropic" : "unknown" } }))).returning();
    for (const run of runs) expect(await retireAiConnectionIntentsAfterSuccessfulRun(db, run.id)).toBe(0);
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.intent.id)))[0]?.status).toBe("pending");
  });

  it("reconciles historical AI requests on the existing connection maintenance sweep", async () => {
    const f = await seed();
    await db.update(issueThreadInteractions).set({ payload: { version: 1, purpose: "ai", serviceSlug: "anthropic", serviceName: "Anthropic",
      requestingAgentId: f.agentId, requestingAgentName: "Assignee", phase: "requested" }, createdAt: new Date("2026-01-01") });
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      status: "succeeded", runtimeMode: "legacy", createdAt: new Date("2026-06-01"), finishedAt: new Date("2026-06-01"),
      usageJson: { provider: "anthropic" } });
    await satisfiedConnectionIntentService(db).sweepPending();
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.intent.id)))[0]?.status).toBe("expired");
  });
});
