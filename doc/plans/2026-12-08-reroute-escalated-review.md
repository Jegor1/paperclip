# Reroute an escalated review (AGE-9024)

Source: spec in AGE-8985 (`review-escalation-routing`), binding security
verdict AGE-9008.

## Problem

When agent reviewers exhaust `maxReviewRounds`, the pending review stage is
handed to the responsible human (`currentParticipant` = user outside the
stage). The hold is sticky: the generic PATCH returns 422 for every other
actor. A board owner sometimes decides that the configured agent reviewer
should take the review back. Today the only way out is a board override that
dissolves the stage, losing review state.

## Contract

`POST /api/issues/:id/review-escalation/reroute`

Body (strict): `targetAgentId` (uuid), `reason` (non-empty), `expectedStatusVersion`
(int >= 0), `idempotencyKey` (1-200 chars).

Authorization (re-checked inside the transaction, under the issue row lock):

- board user with an active `owner`/`admin` membership in the issue company
  (`local_implicit` operator allowed as the local owner);
- agent of the same company, `active`, with an active company membership and an
  explicit grant `issue:reroute_escalated_review` whose scope names the issue
  (`issueId`/`issueIds`), and who manages the stage `returnAssignee` in the
  reporting chain. The actor may not be the target, a participant of the stage
  or the return assignee.
- everything else: 403. `issue:mutate`, `tasks:manage_active_checkouts`, role
  names or task ownership never authorize this action.

Preconditions (otherwise 409, nothing written): `status=in_review`,
`executionState.status=pending`, current stage of type `review` present in the
policy, `currentParticipant` is a user outside the stage participants,
`changesRequestedCount >= maxReviewRounds`, assignee equals that user,
`statusVersion == expectedStatusVersion`, no earlier reroute of this stage.

Target (otherwise 422): agent of the same company, status not
paused/terminated/pending_approval, configured participant of the current
stage, different from `returnAssignee`. Blank reason: 422. Malformed body: 400.

Effect (single transaction): assignee and `currentParticipant` become the target;
status stays `in_review`; stage id/type/index, `completedStageIds`,
`returnAssignee`, `reviewRequest`, `lastDecisionId`, `lastDecisionOutcome` and
`monitor` are kept; `changesRequestedCount` is reset to 0 for the new cycle.
No decision is created. Comment and activity `issue.review_escalation_rerouted`
(actor, grant/scope and grantor, stage, participant/assignee before/after,
counter before/after, reason, idempotency key) are written in the same
transaction. After commit only the target agent is woken.

Idempotency: a repeat with the same `idempotencyKey` and target returns the
recorded result (200, `replayed: true`) without writing; same key with a different
body: 409. At most one reroute per stage: a second escalation of the same stage
must be decided by the human.
