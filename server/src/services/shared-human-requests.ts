import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueThreadInteractions, issues, sharedHumanRequestSubscribers, sharedHumanRequests } from "@paperclipai/db";
import { unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { classifyHumanRequest } from "./human-request-policy.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { recordSharedHumanRequestOutcomeInTx } from "./shared-human-request-outcomes.js";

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
  /** AGE-8349: application deadline (ISO) or hours from now; default 72 h. */
  expiresAt?: string | Date | null;
  expiresInHours?: number | null;
  /** AGE-8349: direct child task holding the work that depends on the answer. */
  dependentIssueId?: string | null;
};

export type SharedHumanRequestWake = (
  agentId: string,
  options: {
    source: "automation";
    triggerDetail: "system";
    reason: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
    requestedByActorType: "system";
    requestedByActorId: string;
  },
) => Promise<unknown>;

export type SharedHumanRequestActor = {
  agentId?: string | null;
  runId?: string | null;
  userId?: string | null;
  identityContextId?: string | null;
};

type SharedHumanRequestRow = typeof sharedHumanRequests.$inferSelect;

const MAX_RESOURCES = 2000;
const HOUR_MS = 3_600_000;
export const HUMAN_REQUEST_DEFAULT_DEADLINE_HOURS = 72;
export const HUMAN_REQUEST_MIN_DEADLINE_HOURS = 1;
export const HUMAN_REQUEST_MAX_DEADLINE_HOURS = 14 * 24;

export function resolveHumanRequestDeadline(
  input: { expiresAt?: string | Date | null; expiresInHours?: number | null },
  now: Date,
) {
  let expiresAt: Date;
  if (input.expiresAt) {
    expiresAt = new Date(input.expiresAt);
  } else {
    expiresAt = new Date(now.getTime() + (input.expiresInHours ?? HUMAN_REQUEST_DEFAULT_DEADLINE_HOURS) * HOUR_MS);
  }
  const deltaMs = expiresAt.getTime() - now.getTime();
  if (
    Number.isNaN(expiresAt.getTime())
    || deltaMs < HUMAN_REQUEST_MIN_DEADLINE_HOURS * HOUR_MS - 60_000
    || deltaMs > HUMAN_REQUEST_MAX_DEADLINE_HOURS * HOUR_MS + 60_000
  ) {
    throw unprocessable(
      `A human request needs a deadline between ${HUMAN_REQUEST_MIN_DEADLINE_HOURS} hour and ${HUMAN_REQUEST_MAX_DEADLINE_HOURS / 24} days from now`,
      { code: "human_request_invalid_deadline" },
    );
  }
  return expiresAt;
}

const OUTCOME_MESSAGES: Record<string, string> = {
  accepted: "Jegor ha risposto sì. Prosegui con la parte che dipendeva da questa autorizzazione, solo sul perimetro esatto della richiesta.",
  rejected: "Jegor ha risposto no. La parte di lavoro che dipendeva da questa autorizzazione è annullata: non eseguirla. Prosegui con il resto del task.",
  expired: "La richiesta è scaduta senza risposta: la scadenza vale come no, mai come sì. La parte dipendente è annullata: non eseguirla. Prosegui con il resto del task.",
  cancelled: "La richiesta è stata ritirata o annullata: vale come no. La parte dipendente è annullata: non eseguirla. Prosegui con il resto del task.",
};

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
  async function subscribe(
    tx: Db,
    request: SharedHumanRequestRow,
    issueId: string,
    actor: SharedHumanRequestActor,
    dependentIssueId: string | null,
  ) {
    await tx.insert(sharedHumanRequestSubscribers).values({
      companyId: request.companyId,
      requestId: request.id,
      issueId,
      subscribedByAgentId: actor.agentId ?? null,
      dependentIssueId,
    }).onConflictDoNothing();
  }

  /** Expire one request past its deadline: card and outcome in one transaction. */
  async function expireRequest(row: Pick<SharedHumanRequestRow, "id" | "interactionId">, now: Date) {
    const expired = await issueThreadInteractionService(db).expirePendingConfirmationForDeadline(
      row.interactionId,
      now,
      async (tx, interaction) => {
        await recordSharedHumanRequestOutcomeInTx(tx, interaction, now);
      },
    );
    if (!expired) await reconcileRequest(row, now);
    return expired !== null;
  }

  /** The card was closed by another path (withdraw, cancel, supersede): copy its outcome. */
  async function reconcileRequest(row: Pick<SharedHumanRequestRow, "id" | "interactionId">, now: Date) {
    return db.transaction(async (tx) => {
      const [interaction] = await tx.select({ id: issueThreadInteractions.id, status: issueThreadInteractions.status })
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, row.interactionId))
        .for("update");
      if (!interaction || interaction.status === "pending") return null;
      return recordSharedHumanRequestOutcomeInTx(tx as unknown as Db, interaction, now);
    });
  }

  return {
    requestOrSubscribe: async (
      issue: { id: string; companyId: string },
      input: SharedHumanRequestInput,
      actor: SharedHumanRequestActor,
    ): Promise<{ request: SharedHumanRequestRow; created: boolean }> => {
      // AGE-8349: only R1–R8 matters reach the human; commands, secrets,
      // manual connections and tests go to IT / Sicurezza / CTO. Nothing is
      // written before this check.
      const verdict = classifyHumanRequest(input);
      if (!verdict.ok) {
        throw unprocessable(verdict.message, {
          code: "human_request_not_for_jegor",
          category: verdict.category,
          destination: verdict.destination,
          rule: verdict.rule,
        });
      }
      const canonical = canonicalHumanRequestScope({ ...input, decisionKind: input.decisionKind.trim().toUpperCase() });
      const addresseeUserId = input.addresseeUserId.trim();
      if (!addresseeUserId) throw unprocessable("A human request needs a human addressee", { code: "human_request_invalid_scope" });
      const now = new Date();
      const expiresAt = resolveHumanRequestDeadline(input, now);
      const dependentIssueId = input.dependentIssueId?.trim() || null;
      if (dependentIssueId) {
        const [dependent] = await db.select({ id: issues.id }).from(issues).where(and(
          eq(issues.id, dependentIssueId),
          eq(issues.companyId, issue.companyId),
          eq(issues.parentId, issue.id),
        ));
        if (!dependent) {
          throw unprocessable("The dependent work must be a direct child task of the requesting task", {
            code: "human_request_invalid_dependent_issue",
          });
        }
      }
      // A pending request already past its deadline is closed first: nobody
      // subscribes to an expired question.
      const stale = await db.select({ id: sharedHumanRequests.id, interactionId: sharedHumanRequests.interactionId })
        .from(sharedHumanRequests)
        .where(and(
          eq(sharedHumanRequests.companyId, issue.companyId),
          eq(sharedHumanRequests.addresseeUserId, addresseeUserId),
          eq(sharedHumanRequests.decisionKind, canonical.decisionKind),
          eq(sharedHumanRequests.action, canonical.action),
          eq(sharedHumanRequests.scopeDigest, canonical.digest),
          eq(sharedHumanRequests.status, "pending"),
          lte(sharedHumanRequests.expiresAt, now),
        ));
      for (const row of stale) await expireRequest(row, now);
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
          )).for("update");
          // AGE-8349: the row lock serializes with the outcome recording
          // (same lock), so a task never subscribes to an answered request
          // after its subscribers received the outcome.
          if (pending) {
            const [interaction] = await tx.select({ status: issueThreadInteractions.status })
              .from(issueThreadInteractions).where(eq(issueThreadInteractions.id, pending.interactionId));
            if (interaction?.status === "pending") {
              await subscribe(tx as unknown as Db, pending, issue.id, actor, dependentIssueId);
              return { request: pending, created: false };
            }
            // The card was answered, expired or withdrawn: an earlier answer is
            // never stretched to a new request.
            // AGE-8349: closing it goes through the single outcome recording,
            // so every subscriber gets the outcome and its wake.
            await recordSharedHumanRequestOutcomeInTx(
              tx as unknown as Db,
              { id: pending.interactionId, status: terminalStatusFor(interaction?.status) },
              now,
            );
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
                  `**Scadenza:** ${expiresAt.toISOString()} · senza risposta entro la scadenza vale come no.`,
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
            expiresAt,
          }).returning();
          await subscribe(tx as unknown as Db, created!, issue.id, actor, dependentIssueId);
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
     * AGE-8349: periodic pass. Expires requests past their deadline (card and
     * outcome together), copies the outcome of cards closed by other paths,
     * then wakes every subscribed agent once (atomic claim on `woken_at`; a
     * failed wake is released for the next pass).
     */
    sweep: async (now: Date, options: { wake?: SharedHumanRequestWake | null; limit?: number } = {}) => {
      const limit = options.limit ?? 100;
      let expired = 0;
      let reconciled = 0;
      let woken = 0;

      const due = await db.select({ id: sharedHumanRequests.id, interactionId: sharedHumanRequests.interactionId })
        .from(sharedHumanRequests)
        .where(and(eq(sharedHumanRequests.status, "pending"), lte(sharedHumanRequests.expiresAt, now)))
        .orderBy(asc(sharedHumanRequests.expiresAt))
        .limit(limit);
      for (const row of due) {
        try {
          if (await expireRequest(row, now)) expired += 1;
        } catch (err) {
          logger.warn({ err, requestId: row.id }, "shared human request expiry failed; retrying next pass");
        }
      }

      const closedElsewhere = await db.select({ id: sharedHumanRequests.id, interactionId: sharedHumanRequests.interactionId })
        .from(sharedHumanRequests)
        .innerJoin(issueThreadInteractions, eq(issueThreadInteractions.id, sharedHumanRequests.interactionId))
        .where(and(eq(sharedHumanRequests.status, "pending"), ne(issueThreadInteractions.status, "pending")))
        .limit(limit);
      for (const row of closedElsewhere) {
        try {
          if (await reconcileRequest(row, now)) reconciled += 1;
        } catch (err) {
          logger.warn({ err, requestId: row.id }, "shared human request reconciliation failed; retrying next pass");
        }
      }

      if (options.wake) {
        const toWake = await db.select({
          subscriberId: sharedHumanRequestSubscribers.id,
          issueId: sharedHumanRequestSubscribers.issueId,
          dependentIssueId: sharedHumanRequestSubscribers.dependentIssueId,
          outcome: sharedHumanRequestSubscribers.outcome,
          assigneeAgentId: issues.assigneeAgentId,
          requestId: sharedHumanRequests.id,
          interactionId: sharedHumanRequests.interactionId,
          decisionKind: sharedHumanRequests.decisionKind,
          action: sharedHumanRequests.action,
          scopeDigest: sharedHumanRequests.scopeDigest,
          title: issueThreadInteractions.title,
        })
          .from(sharedHumanRequestSubscribers)
          .innerJoin(sharedHumanRequests, eq(sharedHumanRequests.id, sharedHumanRequestSubscribers.requestId))
          .innerJoin(issues, eq(issues.id, sharedHumanRequestSubscribers.issueId))
          .innerJoin(issueThreadInteractions, eq(issueThreadInteractions.id, sharedHumanRequests.interactionId))
          .where(and(isNotNull(sharedHumanRequestSubscribers.outcome), isNull(sharedHumanRequestSubscribers.wokenAt)))
          .orderBy(asc(sharedHumanRequestSubscribers.outcomeRecordedAt))
          .limit(limit * 4);
        for (const target of toWake) {
          const [claimed] = await db.update(sharedHumanRequestSubscribers)
            .set({ wokenAt: now })
            .where(and(eq(sharedHumanRequestSubscribers.id, target.subscriberId), isNull(sharedHumanRequestSubscribers.wokenAt)))
            .returning({ id: sharedHumanRequestSubscribers.id });
          if (!claimed || !target.assigneeAgentId) continue;
          const outcome = target.outcome!;
          try {
            await options.wake(target.assigneeAgentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_commented",
              payload: {
                issueId: target.issueId,
                interactionId: target.interactionId,
                humanRequestId: target.requestId,
                humanRequestOutcome: outcome,
                decisionKind: target.decisionKind,
                action: target.action,
                scopeDigest: target.scopeDigest,
                dependentIssueId: target.dependentIssueId,
                paperclipAgentMessage: `Richiesta «${target.title ?? target.action}» (${target.decisionKind} · ${target.action}): ${OUTCOME_MESSAGES[outcome] ?? OUTCOME_MESSAGES.cancelled}`,
                mutation: "interaction",
              },
              idempotencyKey: `shared-human-request:${target.requestId}:${target.issueId}:${outcome}`,
              requestedByActorType: "system",
              requestedByActorId: "shared-human-request",
            });
            woken += 1;
          } catch (err) {
            await db.update(sharedHumanRequestSubscribers)
              .set({ wokenAt: null })
              .where(eq(sharedHumanRequestSubscribers.id, target.subscriberId));
            logger.warn({ err, requestId: target.requestId, issueId: target.issueId }, "shared human request wake failed; retrying next pass");
          }
        }
      }
      return { expired, reconciled, woken };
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
