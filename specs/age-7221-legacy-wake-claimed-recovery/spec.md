# AGE-7221 · Wake claimed su run legacy interrotto: recupero idempotente

## Specify

Sequenza osservata (AGE-6764, 5/12 10:55Z): task `in_progress`, ultima wake `claimed`, run collegato
`interrupted/orphaned_running_run`, `/live-runs=[]`. Il sweep `reconcileStrandedAssignedIssues`
(`server/src/services/recovery/service.ts:4800-4825`, ramo "legacyExecutionNeedsReconciliationWithEvidence")
chiama `terminalizeLegacyExecution` (`legacy-execution-recovery.ts:102`), che può restituire `null`
(`:102-103` e `:125`, stato cambiato) oppure ritornare senza creare action (`:216` hold già risolto per
quel run, `:192` assegnatario diverso o run superato). Il chiamante ignorava l'esito e incrementava
`escalated` comunque, poi `continue`: journal `escalated=18` ripetuto, nessuna action, nessuna wake.
Inoltre ogni passaggio riscriveva il run (nuovo `executionStatusDeliveryId`, `:113`).

Requisiti:
1. R1 — `escalated` conta solo se la transizione è persistita (`terminalizeLegacyExecution` non null)
   E esiste una action con `cause=legacy_execution_requires_reconciliation` e
   `fingerprint=legacy-execution:<runId>` (funzione `hasLegacyExecutionHold`).
2. R2 — Se la hold per quel run esiste già (attiva, escalated o risolta) il sweep NON riscrive il run
   e NON conta escalation: `skipped`.
3. R3 — Nessun replay automatico: il ramo termina sempre con `continue`, mai enqueue di wake. Valgono
   come prima: blocker aperto (task `blocked`), Stop utente (`isOperatorCancelledRun`), review
   pendente (`hasPendingWakeInteraction`), hold `preserve_without_replay_v1`/`replay=blocked`.
4. R4 — Primo passaggio: una sola action board (`upsertSourceScoped`, `maxAttempts: 3`); secondo
   passaggio: nessun duplicato.

## Clarify
- Nessun timer esterno: la correzione sta nel sweep esistente.
- Coordinamento: AGE-6911 (sweep/escalation) e AGE-7071 (deferred wake): nessuna modifica a
  `hasActiveExecutionPath`/`hasLiveDeferredWake`, solo al conteggio e alla riscrittura del run.

## Analyze
R1/R2 → test `issue-recovery-actions.test.ts` blocco "AGE-7221" (embedded Postgres); R3 → test
negativi nello stesso blocco; R4 → primo test del blocco.

## Revisione QA 2 (hold già `resolved`)

Una hold `legacy-execution:<runId>` già `resolved` con issue ancora `in_progress` e nessun percorso vivo non va saltata per sempre. Il sweep (`recovery/service.ts`, ramo `hasLegacyExecutionHold`) distingue:
- hold attiva: skip (la possiede già qualcuno);
- hold `resolved`: `escalateStrandedAssignedIssue` crea una action durevole deduplicata al responsabile e porta l'issue a `blocked`, quindi non viene rivisitata; nessun replay né wake del provider.
Test: `issue-recovery-actions.test.ts`, blocchi AGE-7221 (due passaggi: 1 escalation, poi 0 senza duplicati).
