# Spec · AGE-7075 · cancellazione del run stantio e promozione della wake del nuovo assegnatario

## Problema
Caso AGE-7071. `claimQueuedRun` → `cancelStaleQueuedRun` → `cancelStaleRunInTx` cancella il run
queued dell'ex-assegnatario A con `issue_assignee_changed`, ma nessuno chiama
`releaseIssueExecutionAndPromote`. La wake `deferred_issue_execution` del nuovo assegnatario B resta
orfana. Anche chiamando il rilascio, il pre-drain (`wake-queue/adapters/postgres.ts`) risponde
`released`: un run legacy cancellato senza prove viene giudicato da riconciliare
(`legacyExecutionNeedsReconciliation`).

## Requisiti
- R1. Quando il gate del claim cancella un run queued per `issue_assignee_changed`, dopo il commit
  l'issue viene rilasciato e la wake differita di B diventa un run queued.
- R2. Il pre-drain distingue il run cancellato per staleness e mai partito dallo Stop
  dell'operatore: solo il primo porta la prova `executionRecovery: { kind: "stale_queued_run",
  providerWorkStarted: false }`.
- R3. Lo Stop dell'operatore resta com'era: non promuove wake pendenti né avvia un nuovo run.
- R4. Idempotenza: un secondo passaggio non crea un secondo run di B; la cancellazione resta
  vincolata a `status = queued` (gara queued→running invariata).
- R5. Altri codici di staleness (pausa, attesa risposta, ecc.) non cambiano comportamento.
- R6. Integra la correzione di admission di AGE-7072 (branch costruito sopra quel commit).

## Fuori ambito
Liveness delle deferred (AGE-7073) e promozione dal recovery (AGE-7074).
