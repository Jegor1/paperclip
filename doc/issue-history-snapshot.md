# Issue history snapshot

`GET /api/companies/:companyId/issues/history-snapshot?from=<ISO>&to=<ISO>[&projectId=<UUID>][&after=<UUID>]`
reads historical task status for a window of at most 14 days. The caller needs
`audit:view_issue_history`. This grant is a separate capability from
`audit:view_agent_actions` and does not authorize the agent-actions endpoint.
It is not a task-read grant: every returned task must also pass the normal
current task and project privacy ACLs, including inherited task grants and the
responsible human's access for agent keys. Revoking an ACL affects subsequent
pages immediately.

The endpoint returns up to 100 readable tasks per page, ordered by task UUID.
`truncated: true` means another readable task exists; follow `nextCursor` in the
`after` parameter with the same window and project filter. `truncated: false`
means the page is final, including an exactly full last page. Pagination is over
all readable tasks created by `to`; callers select the open states they need
from `statusAtFrom`, `statusAtTo` and transitions. This avoids computing history
for every company task before applying a page limit. A database statement has a
three-second timeout so even a sparse ACL scan has a hard runtime ceiling.

Each task contains ID, identifier, project ID, creation time, status at both
window edges, at most 50 status transitions within `(from,to]`, and the time and
kind of its last comment or activity within that same interval. No title,
assignee, actor attribution, comment body, run ID or audit details are returned.
`transitionsTruncated: true` means that task had more than 50 transitions in the
window. `historyComplete: false` means a page follows, at least one transition
list was truncated, or retained events cannot establish an edge status. Neither
value proves historical event retention is exhaustive. A missing event yields
null rather than the task's current status.

Provisioning is deliberate per company: the permission has no default grant
or migration. A company permission administrator identifies the active
Controllore by its agent ID and grants only `audit:view_issue_history` to that
agent through the existing principal-permission management path. Before use,
verify the target company and agent ID, inspect existing grants, and confirm
that this operation does not add `audit:view_agent_actions`. Do not copy the
grant to standard-agent defaults or grant it by name at startup. The Controllore
must still hold task and project ACLs for the intended measurement scope.
