import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issueThreadInteractions,
  issues,
  sharedHumanRequestSubscribers,
  sharedHumanRequests,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// Count Slack/chat card publications through the existing bridge.
const publications = vi.hoisted(() => ({ interactionIds: [] as string[] }));
vi.mock("../services/chat-interaction-publications.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/chat-interaction-publications.js")>();
  return {
    ...actual,
    enqueueIssueInteractionChatPublications: async (...args: Parameters<typeof actual.enqueueIssueInteractionChatPublications>) => {
      if (args[1].status === "pending") publications.interactionIds.push(args[1].id);
      return actual.enqueueIssueInteractionChatPublications(...args);
    },
  };
});

const { canonicalHumanRequestScope, sharedHumanRequestService } = await import("../services/shared-human-requests.js");
const { issueThreadInteractionService } = await import("../services/issue-thread-interactions.js");

// AGE-8348: one formal human request per exact perimeter; agent tasks with the
// same perimeter subscribe to the same pending interaction and Slack card.
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describe("canonicalHumanRequestScope", () => {
  it("is independent of resource order, duplicates, whitespace and scope key order", () => {
    const a = canonicalHumanRequestScope({ decisionKind: "R2", action: "delete", resources: [" r2://b/2 ", "r2://b/1", "r2://b/1"], scope: { host: "x", bucket: "b" } });
    const b = canonicalHumanRequestScope({ decisionKind: "R2", action: "delete", resources: ["r2://b/1", "r2://b/2"], scope: { bucket: "b", host: "x" } });
    expect(a.digest).toBe(b.digest);
    expect(a.resources).toEqual(["r2://b/1", "r2://b/2"]);
  });

  it("distinguishes partially overlapping resource lists", () => {
    const a = canonicalHumanRequestScope({ decisionKind: "R2", action: "delete", resources: ["f1", "f2"], scope: {} });
    const b = canonicalHumanRequestScope({ decisionKind: "R2", action: "delete", resources: ["f2", "f3"], scope: {} });
    const c = canonicalHumanRequestScope({ decisionKind: "R2", action: "delete", resources: ["f1", "f2", "f3"], scope: {} });
    expect(new Set([a.digest, b.digest, c.digest]).size).toBe(3);
  });

  it("rejects an empty perimeter", () => {
    expect(() => canonicalHumanRequestScope({ decisionKind: "R2", action: "delete", resources: [" "], scope: {} })).toThrow();
  });
});

describePostgres("shared human requests (AGE-8348)", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID();
  const agentA = randomUUID();
  const agentB = randomUUID();
  const boardUserId = "board-user";
  let counter = 0;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-shared-human-request-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Shared", issuePrefix: "SHR", defaultResponsibleUserId: boardUserId });
    await db.insert(agents).values([
      { id: agentA, companyId, name: "Coder A", role: "engineer", adapterType: "codex_local" },
      { id: agentB, companyId, name: "Coder B", role: "engineer", adapterType: "codex_local" },
    ]);
    await db.insert(authUsers).values({ id: boardUserId, name: "Board", email: `${randomUUID()}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: boardUserId, status: "active", membershipRole: "owner" });
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });
  beforeEach(() => { publications.interactionIds.length = 0; });

  async function agentIssue(agentId: string) {
    counter += 1;
    const [row] = await db.insert(issues).values({
      companyId, title: `Lavoro ${counter}`, status: "in_progress", assigneeAgentId: agentId,
      identifier: `SHR-${1000 + counter}`, priority: "medium",
    }).returning();
    return row!;
  }

  function input(resources: string[]) {
    return {
      addresseeUserId: boardUserId,
      decisionKind: "R2",
      action: "delete_r2_objects",
      resources,
      scope: { bucket: "backup" },
      title: "Cancellare oggetti R2",
      prompt: "Posso cancellare questi oggetti?",
    };
  }

  it("two concurrent requests on the same exact perimeter share one interaction, one card and both subscriptions", async () => {
    const first = await agentIssue(agentA);
    const second = await agentIssue(agentB);
    const svc = sharedHumanRequestService(db);
    const [r1, r2] = await Promise.all([
      svc.requestOrSubscribe(first, input(["backup/a.tar", "backup/b.tar"]), { agentId: agentA }),
      svc.requestOrSubscribe(second, input(["backup/b.tar", "backup/a.tar"]), { agentId: agentB }),
    ]);

    expect(r1.request.id).toBe(r2.request.id);
    expect([r1.created, r2.created].sort()).toEqual([false, true]);
    const requests = await db.select().from(sharedHumanRequests).where(eq(sharedHumanRequests.companyId, companyId));
    expect(requests.filter((r) => r.status === "pending")).toHaveLength(1);
    const pendingInteractions = await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.companyId, companyId));
    expect(pendingInteractions.filter((i) => i.status === "pending")).toHaveLength(1);
    const [interaction] = pendingInteractions;
    expect(interaction).toMatchObject({
      kind: "request_confirmation",
      addresseeUserId: boardUserId,
      effectiveResolverPolicy: "human_only",
      continuationPolicy: "wake_assignee",
    });
    expect(publications.interactionIds).toEqual([interaction!.id]);
    const subscribers = await db.select().from(sharedHumanRequestSubscribers)
      .where(eq(sharedHumanRequestSubscribers.requestId, r1.request.id));
    expect(subscribers.map((s) => s.issueId).sort()).toEqual([first.id, second.id].sort());

    // Retrying the same task does not duplicate the subscription.
    const again = await svc.requestOrSubscribe(second, input(["backup/a.tar", "backup/b.tar"]), { agentId: agentB });
    expect(again.created).toBe(false);
    expect(await db.select().from(sharedHumanRequestSubscribers)
      .where(eq(sharedHumanRequestSubscribers.requestId, r1.request.id))).toHaveLength(2);
  });

  it("partially overlapping deletion batches stay distinct and a yes on one does not authorize the other", async () => {
    const first = await agentIssue(agentA);
    const second = await agentIssue(agentB);
    const svc = sharedHumanRequestService(db);
    const a = await svc.requestOrSubscribe(first, input(["lotto/1", "lotto/2"]), { agentId: agentA });
    const b = await svc.requestOrSubscribe(second, input(["lotto/2", "lotto/3"]), { agentId: agentB });

    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(a.request.id).not.toBe(b.request.id);
    expect(a.request.interactionId).not.toBe(b.request.interactionId);
    expect(publications.interactionIds).toEqual([a.request.interactionId, b.request.interactionId]);

    await issueThreadInteractionService(db).acceptInteraction(
      { id: first.id, companyId, projectId: null, goalId: null, status: first.status },
      a.request.interactionId,
      {},
      { userId: boardUserId },
    );

    const [interactionA] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, a.request.interactionId));
    const [interactionB] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, b.request.interactionId));
    expect(interactionA!.status).toBe("accepted");
    expect(interactionB!.status).toBe("pending");
    expect(await svc.outcomeForIssue(second.id, b.request.id)).toBe("pending");
    expect(await svc.outcomeForIssue(first.id, a.request.id)).toBe("accepted");
    // The accepted answer is not reused by the other perimeter.
    expect(await svc.outcomeForIssue(second.id, a.request.id)).toBeNull();
  });

  it("a closed request is not reused: the same perimeter asked again opens a new request", async () => {
    const first = await agentIssue(agentA);
    const svc = sharedHumanRequestService(db);
    const a = await svc.requestOrSubscribe(first, input(["solo/x"]), { agentId: agentA });
    await issueThreadInteractionService(db).acceptInteraction(
      { id: first.id, companyId, projectId: null, goalId: null, status: first.status },
      a.request.interactionId, {}, { userId: boardUserId },
    );
    const later = await agentIssue(agentB);
    const b = await svc.requestOrSubscribe(later, input(["solo/x"]), { agentId: agentB });
    expect(b.created).toBe(true);
    expect(b.request.id).not.toBe(a.request.id);
  });

  it("the same task asking the same perimeter again after an answer gets a new pending card, never the old yes", async () => {
    const task = await agentIssue(agentA);
    const svc = sharedHumanRequestService(db);
    const a = await svc.requestOrSubscribe(task, input(["stessa/x"]), { agentId: agentA });
    await issueThreadInteractionService(db).acceptInteraction(
      { id: task.id, companyId, projectId: null, goalId: null, status: task.status },
      a.request.interactionId, {}, { userId: boardUserId },
    );
    publications.interactionIds.length = 0;

    const b = await svc.requestOrSubscribe(task, input(["stessa/x"]), { agentId: agentA });
    expect(b.created).toBe(true);
    expect(b.request.id).not.toBe(a.request.id);
    expect(b.request.interactionId).not.toBe(a.request.interactionId);
    expect(await svc.outcomeForIssue(task.id, b.request.id)).toBe("pending");
    expect(publications.interactionIds).toEqual([b.request.interactionId]);

    // A different wording for the same perimeter on the same task is a new
    // request too, not a permanent idempotency conflict.
    await issueThreadInteractionService(db).rejectInteraction(
      { id: task.id, companyId, projectId: null, goalId: null, status: task.status },
      b.request.interactionId, {}, { userId: boardUserId },
    );
    const c = await svc.requestOrSubscribe(task, { ...input(["stessa/x"]), prompt: "Riformulo: posso cancellarlo?" }, { agentId: agentA });
    expect(c.created).toBe(true);
    expect(c.request.interactionId).not.toBe(b.request.interactionId);
    expect(await svc.outcomeForIssue(task.id, c.request.id)).toBe("pending");
  });
});
