# Piano
1. Test rossi di integrazione su DB in `heartbeat-process-recovery.test.ts` (describe AGE-8750):
   wake differita con blocco → 3 sweep senza giri → blocco risolto → un solo giro con la wake e il commento;
   giro annullato per riconciliazione con blocco → 3 sweep senza retry.
2. `recovery/orphan-deferred-promotion.ts`: sotto il lock del task, se c'è un blocco → `waiting`.
3. `recovery/service.ts`: nello sweeper, prima delle corsie, `skipped` se c'è un blocco (todo o ultimo giro non riuscito).
4. Test verdi, suite AGE-7073/7074 di regressione e typecheck su agenzia-build.
