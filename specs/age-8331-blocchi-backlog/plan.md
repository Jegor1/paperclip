# Piano
1. Test rossi in `issues-service.test.ts` (update/create 422, blocco esistente conservato, todo ammesso)
   e in `company-portability.test.ts` (import salta blocker in backlog).
2. Guard in `syncBlockedByIssueIds` + `backlogBlockerRejectionMessage`; skip nell'import portabilità.
3. Servizio `backlog-blocker-migration.ts` + test (anteprima senza scritture, apply, idempotenza).
4. Test `issue-monitor-scheduler`: task migrato → tick → wake `issue_monitor_due` all'assegnatario.
5. Script `scripts/migrate-backlog-blockers.ts` e voce `blockers:migrate-backlog` in package.json.
