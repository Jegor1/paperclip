# Tasks · AGE-7072

- [x] T1 Test di regressione (fallisce sul codice attuale).
- [x] T2 Test negativo partecipante di review.
- [x] T3 Test unitari `decideQueuedRunOwnership`.
- [x] T4 `decideQueuedRunOwnership` nel dominio, riuso in `decideQueuedRunStaleness`.
- [x] T5 Metodo adapter + esposizione in `createRunDispatch`.
- [x] T6 Admission legacy in `queue.ts` con cancel vincolato a `queued`.
- [x] T7 Typecheck e test mirati su agenzia-build.

## Seguito (revisione)
- [x] T8 Ramo holder già in `executionRunId`: un holder `queued` passa da `decideQueuedRunOwnership`
  invece del solo confronto con l'assegnatario. Test negativo parametrizzato su entrambi i rami
  (senza lock e con lock); rosso prima della modifica sul ramo con lock.

## Analyze
- Copertura: R1→T3/T4/T6, R2→T1/T6, R3→T2, R4→T6 (predicato di stato, come il blocco esistente),
  R5→T6 (solo `queued`).
- Rischio: `loadStalenessFacts` con tx prende `FOR UPDATE` sull'issue, già bloccato
  dall'admission nella stessa transazione: nessun deadlock.
