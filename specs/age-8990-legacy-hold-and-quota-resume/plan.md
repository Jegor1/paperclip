# Piano

## Percorso 1: hold legacy affidata all'assegnatario
- `recovery/service.ts`: nuovo `handLegacyExecutionToAssignee(issueId, source, agentId)`.
  - Idoneità: `legacy`, `interrupted`, errorCode di arresto del processo, nessun danno al
    workspace, issue `todo`/`in_progress` con assegnatario = agente del run, lock nullo o del run stesso,
    nessun run più recente sull'issue, budget di 3 affidi in 24 ore.
  - Transazione: blocca l'issue e l'ultima hold `legacy-execution:<run>`. Se manca, non fa nulla.
    Altrimenti la aggiorna a `resolved/handed_back`, owner `agent`, `assigneeReconciliation`
    `{ runId, agentId, state: "pending" }`.
  - Wake `issue_execution_reconciliation_needed` con idempotencyKey
    `legacy-assignee-reconciliation:<run>`, senza `retryOfRunId`. Se è ammessa, `state: "admitted"` e `wakeRunId`.
  - Se `state` è `admitted`, la wake non si ripete. Se è `pending`, si riprova (la chiave rende idempotente).
- Punti di chiamata: il ramo hold della sweep (hold esistente o appena creata) e
  `enqueueStrandedIssueRecovery` dopo `terminalizeLegacyExecution` (sweepStaleIssueLocks).

## Percorso 2: quota
- Il ramo hold della sweep salta i run `provider_quota` (`isProviderQuotaRecovery`).
- Prima del controllo blocker: chiusura di una hold legacy bloccante sul run quota più recente (`handed_back`, owner `system`).
- Ramo quota per `todo`: `scheduleProviderQuotaRetryRun` (run `scheduled_retry`, un solo run per issue).
- Scadenza del monitor quota (`heartbeat/scheduling.ts`, `dispatchClaimedIssueMonitor`) e
  `scheduleBoundedRetryForRun` (`heartbeat/retries.ts`): per un run legacy fermato da `provider_quota`
  la regola di riconciliazione legacy (≥ 2 retry → hold alla board) non si applica. Torna alla board
  solo se c'è un workspace da ripristinare (`legacyProviderQuotaWaitNeedsReconciliation`); altrimenti si
  programma il retry con backoff come continuazione della conversazione. Senza questo, il monitor
  scadeva, terminalizzava il run e rimetteva la hold (scoperto dal test 4 con DB vero).

## Test (DB PostgreSQL di prova esterno su agenzia-build)
`server/src/__tests__/age-8990-recovery-resume.test.ts`, con `heartbeat.wakeup` reale come enqueue:
1. Hold annullata storica (forma AGE-6734) → una wake ammessa; seconda passata → nessuna.
2. Nessuna hold → hold creata e affidata nella stessa passata, una wake.
3. Run `failed` non interrotto → resta alla board (regressione R4).
4. Quota `in_progress` dopo 3 tentativi (failureRetries 2), con hold attiva → monitor programmato; al ritorno della quota il monitor sveglia l'assegnatario.
5. Quota `todo` → run `scheduled_retry` con `scheduledRetryAt` nel futuro; seconda passata → nessun duplicato.
