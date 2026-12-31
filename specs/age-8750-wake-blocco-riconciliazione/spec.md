# AGE-8750 · Niente giri automatici su task con blocco di riconciliazione attivo

## Specify

Dati reali (API, 8/12, AGE-2706, AGE-1675, AGE-4551): ogni giro annullato con
`execution_reconciliation_required` (gate `cancelStaleQueuedRun` del dispatch) nasce da due percorsi dello
sweeper `reconcileStrandedAssignedIssues`:
1. **Promozione delle wake orfane** (`promoteOrphanDeferredWake`, AGE-7074): le wake di commento erano
   correttamente differite (`deferred_issue_execution`) per il blocco, ma dopo 10 minuti lo sweeper le
   promuove a giro (`contextSnapshot.orphanDeferredPromotion.attempt = 1`); il dispatch le annulla.
2. **Retry transitori**: sul giro appena annullato lo sweeper chiama `enqueueStrandedIssueRecovery` con
   `retryOfRunId` → `scheduleBoundedRetryForRun` → retry 1/2 e 2/2 (`transient_failure`), annullati anch'essi.
Ogni commento produce così 3 giri annullati e consuma un tentativo di promozione della wake (al terzo il
task viene messo `blocked`).

Requisiti:
- R1: con un blocco di esecuzione attivo (`getExecutionBlocker` non nullo) lo sweeper non crea wake, giri
  né retry per il task; conta il task come `skipped`.
- R2: la wake differita resta `deferred_issue_execution`, con il contatore dei tentativi invariato.
- R3: tolto il blocco, il passaggio successivo dello sweeper promuove la wake conservata una volta sola,
  con il commento; i passaggi seguenti non creano altri giri.
- Fuori ambito: la riconciliazione automatica dello stop pulito (AGE-8749), il drenaggio al rilascio (AGE-8748).

## Clarify
- Il controllo nello sweeper si fa solo per task `todo` o con ultimo giro non riuscito: sono gli unici casi
  in cui una corsia crea un successore. Così non si aggiungono letture per ogni task sano.
- Il percorso di accodamento (`enqueueWakeup`) già differisce le wake con blocco: non si tocca.
