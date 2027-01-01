---
title: Legacy missing-worktree finalization reconciliation
summary: Server-verified administrative repair of a legacy finalization barrier
---

# Legacy missing-worktree finalization reconciliation

An instance administrator may reconcile a legacy run whose recorded Git worktree is
gone after a failed `workspace_finalize`. This closes the dependency barrier only
after the server proves that the failure recorded a clean worktree with zero status
entries and that its exact HEAD commit and tree are still in the project repository.
It creates and verifies `refs/paperclip/rescue/<workspace-id>/<run-id>` to retain
the commit. It does not recover files into a worktree or change the task, run,
failed operation, or existing comments.

`POST /api/execution-workspaces/:id/reconcile-legacy-finalization`

The caller must be an instance administrator with access to the workspace's
company. The JSON body contains `issueId`, `runId`, and `failedOperationId`.
These IDs must identify the same company, done task, terminal legacy run, and
recorded Git worktree. The failed operation must contain the complete server
recorded `workspaceValidation` proof. The project repository must still exist,
and the worktree path must be absent. Any later workspace operation or conflicting
rescue ref prevents reconciliation. An identical repeat returns `200` and the
same operation; the first successful call returns `201`.

The response contains `{ "operation": { ... }, "created": true | false }`.
The new operation has phase `workspace_finalize_reconciliation` and status
`succeeded`, with source operation, HEAD, tree, rescue ref, and verification time
in metadata. The task receives an audit comment and the activity log records
`workspace_finalization.reconciled`. Readiness recognizes only this exact receipt
for the failed operation; it does not treat the failed `workspace_finalize` as
successful. A newer operation reopens the barrier. Each successful call requests
the idempotent dependency wake after the receipt commits.

## After deployment

Read the affected task, run, workspace, and failed operation through the API.
Select the exact failed operation that recorded clean/0 evidence and its HEAD.
Call this endpoint with their IDs. The server then performs fresh Git and state
verification and creates the rescue ref. Check the returned operation, task
comment, and activity. Read the dependent task's blocker readiness separately.
Keep the existing QA comments and failure record as the historical source of
truth. Do not patch the database directly.
