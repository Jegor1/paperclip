import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companyMemberships,
  issues,
  principalPermissionGrants,
  type Db,
} from "@paperclipai/db";
import type { IssueExecutionStagePrincipal } from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import {
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
  resolveMaxReviewRounds,
} from "./issue-execution-policy.js";
import { executionIssueCondition } from "./issue-visibility.js";
import { executeIssuePostCommitActions, issueService, type IssuePostCommitAction } from "./issues.js";

/**
 * Reroute a review that the round circuit breaker escalated to a human back to
 * a configured agent participant of the same stage (AGE-9024, security verdict
 * AGE-9008). This is a dedicated, audited path: the generic PATCH keeps
 * rejecting non-participants during the escalated hold.
 */
export const REROUTE_ESCALATED_REVIEW_PERMISSION = "issue:reroute_escalated_review" as const;
export const REVIEW_ESCALATION_REROUTED_ACTION = "issue.review_escalation_rerouted" as const;

const INELIGIBLE_AGENT_STATUSES = new Set(["paused", "terminated", "pending_approval"]);

export type ReviewEscalationRerouteActor =
  | { type: "board"; userId: string; localImplicit: boolean; runId?: string | null }
  | { type: "agent"; agentId: string; runId?: string | null };

export interface RerouteEscalatedReviewInput {
  issueId: string;
  companyId: string;
  targetAgentId: string;
  reason: string;
  expectedStatusVersion: number;
  idempotencyKey: string;
  actor: ReviewEscalationRerouteActor;
}

type AuthorizationRecord =
  | { kind: "local_implicit" }
  | { kind: "membership"; membershipRole: string }
  | {
      kind: "grant";
      permissionKey: typeof REROUTE_ESCALATED_REVIEW_PERMISSION;
      grantId: string;
      scope: Record<string, unknown> | null;
      grantedByUserId: string | null;
      managesReturnAssigneeAgentId: string;
    };

function samePrincipal(a: IssueExecutionStagePrincipal | null | undefined, b: IssueExecutionStagePrincipal | null | undefined) {
  if (!a || !b || a.type !== b.type) return false;
  return a.type === "agent" ? a.agentId === b.agentId : a.userId === b.userId;
}

function scopeIssueIds(scope: Record<string, unknown> | null): string[] {
  if (!scope) return [];
  const values = [scope.issueId, ...(Array.isArray(scope.issueIds) ? scope.issueIds : [])];
  return values.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function rejectAuth(message: string, code: string): never {
  throw forbidden(message, { code });
}

export function reviewEscalationRerouteService(db: Db) {
  const svc = issueService(db);

  async function managesAgent(tx: Db, companyId: string, managerAgentId: string, agentId: string) {
    const rows = await tx
      .select({ id: agents.id, reportsTo: agents.reportsTo })
      .from(agents)
      .where(eq(agents.companyId, companyId));
    const byId = new Map(rows.map((row) => [row.id, row]));
    let cursor = byId.get(agentId)?.reportsTo ?? null;
    for (let depth = 0; cursor && depth < 50; depth += 1) {
      if (cursor === managerAgentId) return true;
      cursor = byId.get(cursor)?.reportsTo ?? null;
    }
    return false;
  }

  async function authorize(
    tx: Db,
    input: RerouteEscalatedReviewInput,
    stage: { participants: IssueExecutionStagePrincipal[] } | null,
    returnAssignee: IssueExecutionStagePrincipal | null,
  ): Promise<AuthorizationRecord> {
    const actor = input.actor;
    if (actor.type === "board") {
      if (actor.localImplicit) return { kind: "local_implicit" };
      const membership = await tx
        .select({ membershipRole: companyMemberships.membershipRole })
        .from(companyMemberships)
        .where(and(
          eq(companyMemberships.companyId, input.companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, actor.userId),
          eq(companyMemberships.status, "active"),
        ))
        .then((rows) => rows[0] ?? null);
      const role = membership?.membershipRole ?? null;
      if (role !== "owner" && role !== "admin") {
        rejectAuth("Rerouting an escalated review requires an active owner or admin membership", "review_reroute_forbidden");
      }
      return { kind: "membership", membershipRole: role };
    }

    const actorAgent = await tx
      .select({ id: agents.id, status: agents.status })
      .from(agents)
      .where(and(eq(agents.id, actor.agentId), eq(agents.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!actorAgent || INELIGIBLE_AGENT_STATUSES.has(actorAgent.status)) {
      rejectAuth("Actor agent is not active in this company", "review_reroute_forbidden");
    }
    const membership = await tx
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, input.companyId),
        eq(companyMemberships.principalType, "agent"),
        eq(companyMemberships.principalId, actor.agentId),
        eq(companyMemberships.status, "active"),
      ))
      .then((rows) => rows[0] ?? null);
    if (!membership) rejectAuth("Actor agent has no active company membership", "review_reroute_forbidden");

    const grant = await tx
      .select()
      .from(principalPermissionGrants)
      .where(and(
        eq(principalPermissionGrants.companyId, input.companyId),
        eq(principalPermissionGrants.principalType, "agent"),
        eq(principalPermissionGrants.principalId, actor.agentId),
        eq(principalPermissionGrants.permissionKey, REROUTE_ESCALATED_REVIEW_PERMISSION),
      ))
      .then((rows) => rows[0] ?? null);
    if (!grant) rejectAuth(`Missing permission: ${REROUTE_ESCALATED_REVIEW_PERMISSION}`, "review_reroute_missing_grant");
    // The grant must name this issue: an unscoped grant would turn a one-off
    // decision into a standing company-wide override.
    if (!scopeIssueIds(grant.scope ?? null).includes(input.issueId)) {
      rejectAuth(`Permission ${REROUTE_ESCALATED_REVIEW_PERMISSION} does not cover this issue`, "review_reroute_grant_scope");
    }

    const actorPrincipal: IssueExecutionStagePrincipal = { type: "agent", agentId: actor.agentId, userId: null };
    if (
      actor.agentId === input.targetAgentId ||
      samePrincipal(actorPrincipal, returnAssignee) ||
      (stage?.participants ?? []).some((participant) => samePrincipal(participant, actorPrincipal))
    ) {
      rejectAuth("Reviewers, the return assignee and the target cannot reroute their own review", "review_reroute_self");
    }
    if (returnAssignee?.type !== "agent" || !returnAssignee.agentId ||
        !(await managesAgent(tx, input.companyId, actor.agentId, returnAssignee.agentId))) {
      rejectAuth("Actor does not manage the review return assignee", "review_reroute_not_manager");
    }
    return {
      kind: "grant",
      permissionKey: REROUTE_ESCALATED_REVIEW_PERMISSION,
      grantId: grant.id,
      scope: grant.scope ?? null,
      grantedByUserId: grant.grantedByUserId ?? null,
      managesReturnAssigneeAgentId: returnAssignee.agentId,
    };
  }

  return {
    reroute: async (input: RerouteEscalatedReviewInput) => {
      const reason = input.reason.trim();
      if (!reason) throw unprocessable("A reason is required to reroute an escalated review", { code: "review_reroute_reason_required" });

      const publications: ActivityPublication[] = [];
      const postCommitActions: IssuePostCommitAction[] = [];
      const result = await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const locked = await rawTx
          .select()
          .from(issues)
          .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId), executionIssueCondition()))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!locked) throw notFound("Issue not found");

        const policy = normalizeIssueExecutionPolicy(locked.executionPolicy);
        const state = parseIssueExecutionState(locked.executionState);
        const stage = policy?.stages.find((candidate) => candidate.id === state?.currentStageId) ?? null;
        const authorization = await authorize(tx, input, stage, state?.returnAssignee ?? null);

        const actorType = input.actor.type === "agent" ? "agent" : "user";
        const actorId = input.actor.type === "agent" ? input.actor.agentId : input.actor.userId;

        const previous = await rawTx
          .select({ details: activityLog.details, actorType: activityLog.actorType, actorId: activityLog.actorId })
          .from(activityLog)
          .where(and(
            eq(activityLog.companyId, input.companyId),
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, locked.id),
            eq(activityLog.action, REVIEW_ESCALATION_REROUTED_ACTION),
          ));
        const replay = previous.find((row) => row.details?.idempotencyKey === input.idempotencyKey);
        if (replay) {
          const details = replay.details ?? {};
          if (details.targetAgentId !== input.targetAgentId || details.reason !== reason ||
              replay.actorType !== actorType || replay.actorId !== actorId) {
            throw conflict("Idempotency key was already used for a different reroute", { code: "review_reroute_idempotency_conflict" });
          }
          return { issue: locked, comment: null, replayed: true as const };
        }

        const participant = state?.currentParticipant ?? null;
        const stateConflict = (message: string, code: string) => conflict(message, { code, issueId: locked.id });
        if (locked.status !== "in_review") throw stateConflict("Issue is not in review", "review_reroute_not_in_review");
        if (!policy || !state || state.status !== "pending" || !stage || stage.type !== "review" || state.currentStageType !== "review") {
          throw stateConflict("No pending review stage to reroute", "review_reroute_no_pending_review");
        }
        if (!participant || participant.type !== "user" || !participant.userId ||
            stage.participants.some((candidate) => samePrincipal(candidate, participant))) {
          throw stateConflict("The review is not escalated to a human outside the stage", "review_reroute_not_escalated");
        }
        const roundsBefore = state.changesRequestedCount ?? 0;
        if (roundsBefore < resolveMaxReviewRounds(policy)) {
          throw stateConflict("Review rounds are not exhausted", "review_reroute_rounds_not_exhausted");
        }
        if (locked.assigneeUserId !== participant.userId || locked.assigneeAgentId) {
          throw stateConflict("Issue assignee does not match the escalated reviewer", "review_reroute_assignee_mismatch");
        }
        if (locked.statusVersion !== input.expectedStatusVersion) {
          throw conflict("Issue changed since it was read", {
            code: "review_reroute_stale_version", expectedStatusVersion: input.expectedStatusVersion, statusVersion: locked.statusVersion,
          });
        }
        if (previous.some((row) => row.details?.stageId === stage.id)) {
          throw stateConflict("This review stage was already rerouted once; the escalated human must decide", "review_reroute_already_used");
        }

        const targetPrincipal: IssueExecutionStagePrincipal = { type: "agent", agentId: input.targetAgentId, userId: null };
        const target = await rawTx
          .select({ id: agents.id, status: agents.status })
          .from(agents)
          .where(and(eq(agents.id, input.targetAgentId), eq(agents.companyId, input.companyId)))
          .then((rows) => rows[0] ?? null);
        if (!target) throw unprocessable("Target agent not found in this company", { code: "review_reroute_target_unknown" });
        if (INELIGIBLE_AGENT_STATUSES.has(target.status)) {
          throw unprocessable("Target agent is not active", { code: "review_reroute_target_inactive" });
        }
        if (!stage.participants.some((candidate) => samePrincipal(candidate, targetPrincipal))) {
          throw unprocessable("Target agent is not a configured participant of the current review stage", { code: "review_reroute_target_not_participant" });
        }
        if (samePrincipal(targetPrincipal, state.returnAssignee)) {
          throw unprocessable("Target agent is the review return assignee", { code: "review_reroute_target_is_return_assignee" });
        }

        // Keep every stored field (stage, decisions, return assignee, review
        // request, monitor); only the holder and the round counter change.
        const storedState = (locked.executionState ?? {}) as Record<string, unknown>;
        const nextState = { ...storedState, currentParticipant: targetPrincipal, changesRequestedCount: 0 };

        const commentActor = input.actor.type === "agent"
          ? { agentId: input.actor.agentId, runId: input.actor.runId ?? null }
          : { userId: input.actor.userId, runId: input.actor.runId ?? null };
        const comment = await svc.addComment(
          locked.id,
          [
            `Review escalation rerouted to the configured reviewer after ${roundsBefore} rounds.`,
            "The review stage stays pending: no approval was recorded and the pending review must still be completed.",
            "",
            `Reason: ${reason}`,
          ].join("\n"),
          commentActor,
          input.actor.type === "agent" ? undefined : { authorType: "user" },
          tx,
        );
        const updated = await svc.update(
          locked.id,
          {
            assigneeAgentId: input.targetAgentId,
            assigneeUserId: null,
            executionState: nextState as typeof issues.$inferInsert.executionState,
            companyGuard: input.companyId,
            ...(input.actor.type === "agent"
              ? { actorAgentId: input.actor.agentId, actorRunId: input.actor.runId ?? null }
              : { actorUserId: input.actor.userId }),
          },
          tx,
          publications,
          postCommitActions,
        );
        if (!updated) throw notFound("Issue not found");

        await logActivity(tx, {
          companyId: updated.companyId,
          actorType,
          actorId,
          agentId: input.actor.type === "agent" ? input.actor.agentId : null,
          runId: input.actor.runId ?? null,
          action: REVIEW_ESCALATION_REROUTED_ACTION,
          entityType: "issue",
          entityId: updated.id,
          issueId: updated.id,
          details: {
            identifier: updated.identifier,
            idempotencyKey: input.idempotencyKey,
            reason,
            stageId: stage.id,
            stageType: stage.type,
            targetAgentId: input.targetAgentId,
            commentId: comment.id,
            accessBasis: authorization,
            expectedStatusVersion: input.expectedStatusVersion,
            before: {
              assigneeAgentId: locked.assigneeAgentId,
              assigneeUserId: locked.assigneeUserId,
              participant,
              changesRequestedCount: roundsBefore,
              statusVersion: locked.statusVersion,
            },
            after: {
              assigneeAgentId: updated.assigneeAgentId,
              assigneeUserId: updated.assigneeUserId,
              participant: targetPrincipal,
              changesRequestedCount: 0,
              statusVersion: updated.statusVersion,
            },
            returnAssignee: state.returnAssignee,
            lastDecisionId: state.lastDecisionId ?? null,
          },
        }, publications);
        return { issue: updated, comment, replayed: false as const };
      });
      for (const publication of publications) publishActivity(publication);
      await executeIssuePostCommitActions(db, postCommitActions);
      return result;
    },
  };
}

