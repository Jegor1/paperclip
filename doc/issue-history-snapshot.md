# Issue history snapshot

`GET /api/companies/:companyId/issues/history-snapshot?from=<ISO>&to=<ISO>`
returns a company-scoped historical task read. `projectId` is optional. The
window is at most 14 days. The caller needs `audit:view_issue_history`; this
grant does not authorize the full agent-action audit.

The response includes the task status at both window edges, status
transitions, and the timestamp and kind of the last retained task comment or
activity. It omits comment bodies, run details, and audit details. Historical
status comes from task activity events, including creation, checkout, release,
and status updates. A missing event yields a null status and
`historyComplete: false`; consumers must not treat the current task status as
historical evidence. Results are capped at 2,000 tasks and report truncation.

`historyComplete: true` means the returned task statuses were derived from
retained events and the result was not truncated. It does not prove that every
historical event was recorded or retained. The separate `history-window`
endpoint supplies retained heartbeat and routine revisions; its scope and
coverage rules are documented in [history-window.md](history-window.md).
