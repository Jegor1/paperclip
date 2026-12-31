# Piano

1. Nuovo modulo `server/src/services/recovery/deferred-wake-liveness.ts`:
   `DEFERRED_WAKE_FRESH_MS = 10 min`, `DEFERRED_WAKE_HOLDER_RUN_STATUSES`,
   `isDeferredWakeLiveExecutionPath({ wake, issue, holderRuns, now })`.
2. `recovery/service.ts` `hasActiveExecutionPath`: legge le wake differite (agente, `createdAt`),
   l'assegnatario del task e i run holder dello stesso task (qualunque agente) e applica il criterio.
3. `recovery/issue-graph-liveness.ts`: le voci `deferred_issue_execution` di `queuedWakeRequests`
   passano dal criterio con `activeRuns` come holder; vale anche per l'elenco dei percorsi mostrati.
4. `task-watchdogs.ts`: la query delle wake legge `createdAt`; il classificatore filtra le differite
   col criterio usando `activeRuns`, l'assegnatario del task e `evaluatedAt`.
5. TDD: test prima rossi, poi codice.
