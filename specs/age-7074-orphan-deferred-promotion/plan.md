# Piano

1. Nuovo modulo `server/src/services/recovery/orphan-deferred-promotion.ts`:
   `promoteOrphanDeferredWake(db, { companyId, issueId, now }, hooks)` in una transazione:
   lock del task, cancellazione wake di assegnazione degli ex-assegnatari, controllo holder,
   scelta della wake più vecchia dell'assegnatario oltre 10 minuti, tetto tentativi, CAS
   `deferred_issue_execution → queued`, insert del run `queued`, collegamento `runId`, lock
   d'esecuzione del task. Dopo il commit `hooks.onRunQueued`.
2. `recovery/service.ts`: nel ramo `todo` di `reconcileStrandedAssignedIssues`, prima del dispatch
   iniziale, chiama la promozione (dep opzionale). `promoted` → contatore
   `orphanDeferredPromoted`; `exhausted` → il task è già `blocked` dalla transazione della
   promozione, l'escalation registra solo azione e avviso (e li salta se il task è stato
   riassegnato nel frattempo); `waiting` → skip.
3. `heartbeat.ts`: collega la dep con risoluzione del responsabile, sessione e avvio del run.
4. TDD: test prima rossi, poi codice.
