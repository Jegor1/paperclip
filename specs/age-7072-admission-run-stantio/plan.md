# Piano · AGE-7072

## Dominio (`modules/run-dispatch/domain/policy.ts`)
- Nuova `decideQueuedRunOwnership(facts: QueuedRunFacts)`: chiama `decideIssueOwnership` con gli
  stessi bypass oggi passati da `decideQueuedRunStaleness`. `decideQueuedRunStaleness` la riusa
  (una sola fonte della regola).

## Adapter (`modules/run-dispatch/adapters/postgres.ts`)
- Nuovo metodo `decideQueuedRunOwnershipInTx(tx, run)`: legge i fatti con `loadStalenessFacts`
  dentro la transazione dell'admission e ritorna `current_owner | reassigned`.
- Esposto da `createRunDispatch` come `decideQueuedRunOwnership({ tx, run })`.

## Admission (`services/heartbeat/queue.ts`, ricerca legacy)
- Se `legacyRun.status === "queued"` e l'ownership è `reassigned`: UPDATE a `cancelled` /
  `lock_released_on_reassignment` vincolato a `status = 'queued'`, cancella la wake request, emette
  l'evento di cancellazione, non scrive `executionRunId`. Se zero righe (gara), rilegge il run e lo
  adotta come oggi.
- `queue.ts` dipendenze: `runDispatch` include `decideQueuedRunOwnership`.

## Test
- `__tests__/heartbeat-lock-release-on-reassignment.test.ts`: due casi nuovi (regressione e negativo).
- `modules/run-dispatch/domain/policy.test.ts`: casi unitari di `decideQueuedRunOwnership`.
