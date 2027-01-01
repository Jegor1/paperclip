import { and, eq, inArray, lte, notInArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues, sharedHumanRequestSubscribers, sharedHumanRequests } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { logActivity } from "./activity-log.js";

// AGE-8349 (AGE-8326, contract point 4): one outcome per shared human request,
// recorded in the same transaction that resolves its interaction, copied to
// every subscribed task. Yes keeps the dependent work; no, deadline or
// withdrawal cancels it. Agents are woken after commit by the sweep in
// shared-human-requests.ts. A deadline never becomes a yes.

export type SharedHumanRequestOutcome = "accepted" | "rejected" | "expired" | "cancelled";

type Tx = Pick<Db, "select" | "update" | "insert" | "execute">;

export function sharedOutcomeForInteractionStatus(status: string): SharedHumanRequestOutcome | null {
  switch (status) {
    case "pending":
      return null;
    case "accepted":
      return "accepted";
    case "rejected":
      return "rejected";
    case "expired":
      return "expired";
    default:
      return "cancelled";
  }
}

export function sharedHumanRequestExpiredError(expiresAt: Date) {
  return conflict(
    `Richiesta a Jegor scaduta il ${expiresAt.toISOString()}: la scadenza vale come no, mai come sì. Serve una nuova richiesta.`,
    { code: "human_request_expired", expiresAt: expiresAt.toISOString() },
  );
}

/**
 * Before a yes is stored: a request past its deadline cannot be accepted,
 * even if the sweep has not expired its card yet.
 */
export async function assertSharedHumanRequestAcceptableInTx(tx: Tx, interactionId: string, now: Date) {
  const [expired] = await tx.select({ expiresAt: sharedHumanRequests.expiresAt })
    .from(sharedHumanRequests)
    .where(and(
      eq(sharedHumanRequests.interactionId, interactionId),
      eq(sharedHumanRequests.status, "pending"),
      lte(sharedHumanRequests.expiresAt, now),
    ));
  if (expired) throw sharedHumanRequestExpiredError(expired.expiresAt);
}

/**
 * Records the single outcome of the shared request behind `interaction`, if
 * any. Returns null when the interaction is not a shared request or the
 * outcome was already recorded (only the first resolution counts).
 */
export async function recordSharedHumanRequestOutcomeInTx(
  tx: Tx,
  interaction: { id: string; status: string },
  now: Date,
  actor: { userId?: string | null; agentId?: string | null; runId?: string | null } = {},
) {
  const outcome = sharedOutcomeForInteractionStatus(interaction.status);
  if (!outcome) return null;
  const [pending] = await tx.select().from(sharedHumanRequests)
    .where(and(eq(sharedHumanRequests.interactionId, interaction.id), eq(sharedHumanRequests.status, "pending")))
    .for("update");
  if (!pending) return null;
  if (outcome === "accepted" && pending.expiresAt.getTime() <= now.getTime()) {
    throw sharedHumanRequestExpiredError(pending.expiresAt);
  }

  const [request] = await tx.update(sharedHumanRequests)
    .set({ status: outcome, resolvedAt: now, updatedAt: now })
    .where(and(eq(sharedHumanRequests.id, pending.id), eq(sharedHumanRequests.status, "pending")))
    .returning();
  if (!request) return null;

  const subscribers = await tx.update(sharedHumanRequestSubscribers)
    .set({ outcome, outcomeRecordedAt: now })
    .where(eq(sharedHumanRequestSubscribers.requestId, request.id))
    .returning();

  const cancelledDependentIds = new Set<string>();
  if (outcome !== "accepted") {
    const dependentIds = subscribers.map((s) => s.dependentIssueId).filter((id): id is string => Boolean(id));
    if (dependentIds.length > 0) {
      const cancelled = await tx.update(issues)
        .set({ status: "cancelled", cancelledAt: now, updatedAt: now })
        .where(and(
          eq(issues.companyId, request.companyId),
          inArray(issues.id, dependentIds),
          notInArray(issues.status, ["done", "cancelled"]),
        ))
        .returning({ id: issues.id });
      for (const row of cancelled) cancelledDependentIds.add(row.id);
    }
  }

  const auditActor = actor.userId
    ? { actorType: "user" as const, actorId: actor.userId }
    : actor.agentId
      ? { actorType: "agent" as const, actorId: actor.agentId, agentId: actor.agentId, runId: actor.runId ?? null }
      : { actorType: "system" as const, actorId: "shared-human-request" };
  const common = {
    requestId: request.id,
    interactionId: request.interactionId,
    decisionKind: request.decisionKind,
    action: request.action,
    scopeDigest: request.scopeDigest,
    outcome,
    expiresAt: request.expiresAt.toISOString(),
  };
  await logActivity(tx as unknown as Db, {
    companyId: request.companyId,
    ...auditActor,
    action: "issue.human_request_resolved",
    entityType: "issue",
    entityId: request.originIssueId,
    details: { ...common, subscriberIssueIds: subscribers.map((s) => s.issueId) },
  });
  for (const subscriber of subscribers) {
    await logActivity(tx as unknown as Db, {
      companyId: request.companyId,
      ...auditActor,
      action: "issue.human_request_outcome",
      entityType: "issue",
      entityId: subscriber.issueId,
      details: {
        ...common,
        dependentIssueId: subscriber.dependentIssueId,
        dependentIssueCancelled: subscriber.dependentIssueId ? cancelledDependentIds.has(subscriber.dependentIssueId) : false,
      },
    });
  }
  return { request, subscribers, cancelledDependentIds: [...cancelledDependentIds] };
}
