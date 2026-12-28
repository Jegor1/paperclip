# Historical task window

`GET /api/companies/:companyId/history-window` is a read-only, company-scoped
projection for an agent API key or board reader with company-scope read access.
It accepts required ISO timestamps `from` and `to` (UTC is recommended), with a
maximum span of 14 days. The interval is half-open: `from <= timestamp < to`.
`projectId`, `agentId`, and `routineId` are optional UUID filters. `limit`
defaults to 100 and is capped at 200. Follow `nextCursor` with the same filters
for stable issue-ID pagination; a null cursor ends the task list. `projectId`
restricts the task list to that project's current membership. Supply the
product's project ID when measuring only product work.

Each item has the task ID, current project and assignee IDs, its status just
before `from`, its status just before `to`, status transitions in the window,
and the latest retained agent comment or commit/PR work product created in the
window. `lastProgress: null` means no such retained evidence exists. No comment
body or agent configuration snapshot is returned. `heartbeatAtFrom` gives the
last known enabled value at the window start, or `null` when no revision can
establish it. `heartbeatChanges` contains enabled-value changes from persisted agent configuration revisions for page
assignees, transition actors, and an explicitly requested `agentId`.
`triggersAtFrom` gives values from the last revision before the window, when one
exists. `triggerChanges` contains enabled-value changes from retained routine revisions;
`routineRuns` contains retained firings of a currently named “Giro sbloccatore”
routine. Pass `routineId` to avoid dependence on its present title.

The endpoint cannot reconstruct a configuration change that predates the
revision log or was made without a revision. It cannot infer a missing routine
trigger from a missing run: deleted routines cascade-delete runs, and an old
routine may have been renamed. Its `coverage` field states these limits for
every response. Historical project membership and assignee are not reconstructed.
The task status is reconstructed from `issue.updated` activity receipts and the
current state; a status mutation that omitted its activity receipt cannot be
recovered. The snapshot is repeatable for retained records, but deleting source
records or changing their timestamps changes the result.

Example (the API key is supplied through the environment):

```sh
base="${PAPERCLIP_API_URL%/}"; base="${base%/api}"
curl -fsS -H "Authorization: Bearer $PAPERCLIP_API_KEY" \
  "$base/api/companies/$PAPERCLIP_COMPANY_ID/history-window?from=2026-12-25T21%3A00%3A00Z&to=2026-12-26T07%3A00%3A00Z&limit=100"
```

The ordinary `GET /api/companies/:companyId/activity` endpoint also accepts
`after` (inclusive), `before` (exclusive), `offset` (0–10,000), and `limit`
(1–500). It orders by event timestamp and ID descending. For a stable export,
use the history-window cursor instead of an activity offset.
