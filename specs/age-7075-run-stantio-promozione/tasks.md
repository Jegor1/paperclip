# Tasks · AGE-7075

- [x] T1 Test d'integrazione: run queued di A, issue a B, deferred di B → dopo il claim B ha un run
  queued; secondo passaggio idempotente. Rosso sul codice attuale.
- [x] T2 Test negativo: Stop operatore (acknowledged) sul run di A → nessun run di B, deferred intatta.
- [x] T3 Test unitari di `legacyExecutionNeedsReconciliation` sulla nuova prova.
- [x] T4 Prova never-started in `cancelStaleRunInTx`.
- [x] T5 Eccezione nel classificatore.
- [x] T6 Rilascio dopo il commit in `claimQueuedRun`.
- [x] T7 Test mirati e typecheck su agenzia-build.

## Analyze
- Copertura: R1→T1/T4/T5/T6, R2→T3/T4, R3→T2/T3, R4→T1 (secondo passaggio), R5→T3 (`issue_paused`
  resta in riconciliazione), R6→branch sopra 5483346a0.
- Diagnosi verificata in TDD: con il solo rilascio (T6) T1 restava rosso; il pre-drain riportava
  `legacyExecutionNeedsReconciliation: true` → `released`.
