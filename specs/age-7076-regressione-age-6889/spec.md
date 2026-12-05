# Spec · AGE-7076 · regressione completa del caso AGE-6889

## Problema
Caso AGE-7071. AGE-6889 è rimasto todo, assegnato a Merge & Deploy (MD), senza run per 8 ore:
la wake di assegnazione di MD è stata fusa in una wake `deferred_issue_execution` orfana e nessuna
rete di recupero se n'è accorta. Le correzioni sono in AGE-7072 (admission), AGE-7073 (liveness
delle deferred), AGE-7074 (promozione delle orfane) e AGE-7075 (claim gate). Manca un test che
rigiochi l'intera sequenza dell'incidente sui servizi reali.

## Requisiti
- R1. Il test riproduce le quattro transizioni: commento differito durante il run di MD;
  riassegnazione al CIO con stop del run di MD (wake di MD orfana); chiusura del blocco con run del
  CIO queued e `executionRunId` nullo; PATCH cross-issue che riassegna a MD, eseguita sulla route
  reale `PATCH /api/issues/:id` con il CIO come attore.
- R2. Dopo la wake di assegnazione emessa dalla route (`source: assignment`, `mutation: update`)
  MD ha un run queued con `invocationSource: assignment`, senza risveglio manuale; il run queued del
  CIO è cancellato con `lock_released_on_reassignment` e non diventa holder.
- R3. `coalescedCount` della wake orfana resta 0: l'admission non fonde la wake di assegnazione.
- R4. Due passaggi delle reti di recupero (riconciliazione assegnati, ripresa delle code di CIO e MD)
  con la wake orfana oltre i 10 minuti non creano run duplicati né promozioni.
- R5. Se la wake di assegnazione non arriva, la wake orfana scaduta non conta come percorso vivo:
  un passaggio dà a MD un solo run, il secondo nessuno.
- R6. Solo servizi reali su Postgres embedded di test; nessun database di produzione.

## Fuori ambito
Nuove correzioni di codice: il branch integra le PR #22 (AGE-7072) e #26 (AGE-7075), non ancora su
develop, sopra develop che contiene già AGE-7073 e AGE-7074.
