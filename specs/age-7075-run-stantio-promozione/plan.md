# Plan · AGE-7075

1. `run-dispatch/adapters/postgres.ts`, `cancelStaleRunInTx`: per `issue_assignee_changed`,
   `expectedStatus = queued` e `startedAt` nullo, scrivere in `resultJson`
   `executionRecovery: { kind: "stale_queued_run", providerWorkStarted: false }`.
2. `services/legacy-execution-recovery.ts`: un run `cancelled` con `issue_assignee_changed` e
   quella prova non richiede riconciliazione (stesso schema di `ai_connection_wait` e
   `workspace_wait`). Senza la prova (es. Stop operatore) la regola resta conservativa.
3. `services/heartbeat/queue.ts`, `claimQueuedRun`: dopo una cancellazione stantia con
   `issue_assignee_changed`, `releaseIssueExecutionAndPromote(run, { suppressImmediateRecovery,
   deferredPostCommitEffects })`, come le altre cancellazioni pre-avvio dello stesso claim.
   Il rilascio gira in una transazione propria, dopo il commit della cancellazione.

Gare: il rilascio prende il lock dell'issue; il controllo successor e la promozione esistenti
evitano duplicati. Un secondo claim non rientra perché il run non è più `queued`.
