# Plan · AGE-7076

1. Branch `fix/age-7076-regressione-age-6889` da develop (`ecf409b937`, con AGE-7073 e AGE-7074),
   con merge di `fix/age-7072-admission-legacy-run` e `fix/age-7075-stale-run-promote`.
2. Nuovo file `server/src/__tests__/heartbeat-age-6889-regression.test.ts`, sullo schema di
   `heartbeat-lock-release-on-reassignment.test.ts`: agenti MD e CIO con un solo slot occupato da
   un run estraneo, così i run queued restano osservabili.
3. Transizioni 1-3: `heartbeat.wakeup` per commento e chiusura blocco; `heartbeat.cancelRun` con
   `issue_reassigned` per lo stop prima della riassegnazione; aggiornamento di assegnatario e stato.
   Transizione 4: `PATCH /api/issues/:id` sulla route reale (`issueRoutes` con supertest), attore
   CIO dal suo run occupato su un altro issue; la wake di assegnazione è quella emessa dalla route.
4. Reti di recupero: `reconcileStrandedAssignedIssues` e `resumeQueuedRunsForAgent`, due passaggi.
5. Prova rossa: lo stesso test su develop senza #22/#26 deve fallire su R2/R3.
