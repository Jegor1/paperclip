import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueThreadInteractions, sharedHumanRequestSubscribers, sharedHumanRequests } from "@paperclipai/db";
import { unprocessable } from "../errors.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";

// AGE-8348 (AGE-8326, contract points 2-3): a formal human request lives on the
// agent task that waits for it. Its shared key is company + addressee + decision
// kind + action + digest of the exact canonical perimeter. Tasks asking the same
// thing subscribe to the same pending interaction (one Slack card); any other
// perimeter, even partially overlapping, is a distinct request.

export type HumanRequestScopeInput = {
  decisionKind: string;
  action: string;
  resources: readonly string[];
  scope?: Record<string, unknown> | null;
};

export type SharedHumanRequestInput = HumanRequestScopeInput & {
  addresseeUserId: string;
  title: string;
  prompt: string;
  detailsMarkdown?: string | null;
  sourceRunId?: string | null;
};

export type SharedHumanRequestActor = {
  agentId?: string | null;
  runId?: string | null;
  userId?: string | null;
  identityContextId?: string | null;
};

type SharedHumanRequestRow = typeof sharedHumanRequests.$inferSelect;

const MAX_RESOURCES = 2000;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function canonicalHumanRequestScope(input: HumanRequestScopeInput) {
  const decisionKind = input.decisionKind.trim();
  const action = input.action.trim();
  if (!decisionKind || !action) {
    throw unprocessable("A human request needs a decision kind and an action", { code: "human_request_invalid_scope" });
  }
  const resources = [...new Set(input.resources.map((resource) => resource.trim()).filter(Boolean))].sort();
  if (resources.length === 0) {
    throw unprocessable("A human request needs the exact list of resources it covers", { code: "human_request_invalid_scope" });
  }
  if (resources.length > MAX_RESOURCES) {
    throw unprocessable(`A human request covers at most ${MAX_RESOURCES} resources`, { code: "human_request_invalid_scope" });
  }
  const scope = input.scope ?? {};
  const digest = createHash("sha256")
    .update(canonicalJson({ v: 1, decisionKind, action, resources, scope }))
    .digest("hex");
  return { decisionKind, action, resources, scope, digest };
}

function terminalStatusFor(interactionStatus: string | undefined) {
  if (!interactionStatus) return "cancelled";
  return interactionStatus === "pending" ? "pending" : interactionStatus;
}

export function sharedHumanRequestService(db: Db) {
  async function subscribe(tx: Db, request: SharedHumanRequestRow, issueId: string, actor: SharedHumanRequestActor) {
    await tx.insert(sharedHumanRequestSubscribers).values({
      companyId: request.companyId,
      requestId: request.id,
      issueId,
      subscribedByAgentId: actor.agentId ?? null,
    }).onConflictDoNothing();
  }

  return {
    requestOrSubscribe: async (
      issue: { id: string; companyId: string },
      input: SharedHumanRequestInput,
      actor: SharedHumanRequestActor,
    ): Promise<{ request: SharedHumanRequestRow; created: boolean }> => {
      const canonical = canonicalHumanRequestScope(input);
      const addresseeUserId = input.addresseeUserId.trim();
      if (!addresseeUserId) throw unprocessable("A human request needs a human addressee", { code: "human_request_invalid_scope" });
      const key = [issue.companyId, addresseeUserId, canonical.decisionKind, canonical.action, canonical.digest];
      const lockKey = JSON.stringify(key);

      // Set once the card exists; the card lives on its own connection, so if
      // this transaction then fails (insert or commit) it must not stay
      // pending without the request row that lets other tasks subscribe.
      let createdInteractionId: string | null = null;
      try {
        return await db.transaction(async (tx) => {
          // Serialize every request with this exact key; the partial unique index
          // on pending rows is the final guarantee.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 8348))`);
          const [pending] = await tx.select().from(sharedHumanRequests).where(and(
            eq(sharedHumanRequests.companyId, issue.companyId),
            eq(sharedHumanRequests.addresseeUserId, addresseeUserId),
            eq(sharedHumanRequests.decisionKind, canonical.decisionKind),
            eq(sharedHumanRequests.action, canonical.action),
            eq(sharedHumanRequests.scopeDigest, canonical.digest),
            eq(sharedHumanRequests.status, "pending"),
          ));
          if (pending) {
            const [interaction] = await tx.select({ status: issueThreadInteractions.status })
              .from(issueThreadInteractions).where(eq(issueThreadInteractions.id, pending.interactionId));
            if (interaction?.status === "pending") {
              await subscribe(tx as unknown as Db, pending, issue.id, actor);
              return { request: pending, created: false };
            }
            // The card was answered, expired or withdrawn: an earlier answer is
            // never stretched to a new request.
            await tx.update(sharedHumanRequests)
              .set({ status: terminalStatusFor(interaction?.status), updatedAt: new Date() })
              .where(eq(sharedHumanRequests.id, pending.id));
          }

          // The interaction is created on its own connection before this
          // transaction writes rows referencing the issue, so its issue
          // FOR UPDATE lock never waits on us.
          const resourceList = canonical.resources.map((resource) => `- \`${resource}\``).join("\n");
          const interaction = await issueThreadInteractionService(db).create(
            issue,
            {
              kind: "request_confirmation",
              title: input.title,
              summary: `${canonical.decisionKind} · ${canonical.action}`,
              addresseeUserId,
              resolverPolicy: "human_only",
              continuationPolicy: "wake_assignee",
              sourceRunId: input.sourceRunId ?? null,
              // One key per request, never per perimeter: a deterministic key would
              // let the interaction service replay an earlier (already answered)
              // card for the same task, or 409 forever on a reworded prompt.
              idempotencyKey: `shared-human-request:${canonical.digest}:${randomUUID()}`,
              payload: {
                version: 1,
                prompt: input.prompt,
                supersedeOnUserComment: false,
                detailsMarkdown: [
                  input.detailsMarkdown?.trim() || null,
                  `**Tipo:** ${canonical.decisionKind} · **Azione:** ${canonical.action}`,
                  `**Perimetro esatto** (${canonical.resources.length}):\n${resourceList}`,
                  Object.keys(canonical.scope).length ? `**Ambito:** \`${canonicalJson(canonical.scope)}\`` : null,
                ].filter(Boolean).join("\n\n").slice(0, 20000),
              },
            },
            {
              agentId: actor.agentId ?? null,
              runId: actor.runId ?? null,
              userId: actor.userId ?? null,
              identityContextId: actor.identityContextId ?? null,
            },
            // A shared card must not be expired by the same agent asking for a
            // different perimeter on this task.
            { supersedePendingSiblingInteractions: false },
          );
          createdInteractionId = interaction.id;
          const [created] = await tx.insert(sharedHumanRequests).values({
            companyId: issue.companyId,
            addresseeUserId,
            decisionKind: canonical.decisionKind,
            action: canonical.action,
            scopeDigest: canonical.digest,
            resources: canonical.resources,
            scope: canonical.scope,
            originIssueId: issue.id,
            interactionId: interaction.id,
            createdByAgentId: actor.agentId ?? null,
            createdByUserId: actor.userId ?? null,
          }).returning();
          await subscribe(tx as unknown as Db, created!, issue.id, actor);
          return { request: created!, created: true };
        });
      } catch (error) {
        if (createdInteractionId) {
          await issueThreadInteractionService(db).withdrawInteraction(
            issue,
            createdInteractionId,
            { reason: "Shared human request could not be recorded" },
            { agentId: actor.agentId ?? null, runId: actor.runId ?? null, userId: actor.userId ?? null },
          ).catch(() => undefined);
        }
        throw error;
      }
    },

    /**
     * Outcome of a shared request for one subscribed task: the interaction
     * status, or null when the task is not subscribed to that exact request.
     */
    outcomeForIssue: async (issueId: string, requestId: string): Promise<string | null> => {
      const [row] = await db.select({ status: issueThreadInteractions.status })
        .from(sharedHumanRequestSubscribers)
        .innerJoin(sharedHumanRequests, eq(sharedHumanRequests.id, sharedHumanRequestSubscribers.requestId))
        .innerJoin(issueThreadInteractions, eq(issueThreadInteractions.id, sharedHumanRequests.interactionId))
        .where(and(eq(sharedHumanRequestSubscribers.issueId, issueId), eq(sharedHumanRequestSubscribers.requestId, requestId)));
      return row?.status ?? null;
    },
  };
}
