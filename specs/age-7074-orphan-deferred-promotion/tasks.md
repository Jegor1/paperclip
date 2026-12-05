# Tasks

- [x] T1 test: todo assegnato a B + wake orfana > 10 min → un run di B (stessa wake), secondo passaggio nessun run nuovo
- [x] T2 test: holder running → wake in attesa, nessun run nuovo
- [x] T3 test: wake di assegnazione dell'ex-assegnatario → cancellata, nessun run dell'ex-assegnatario
- [x] T4 test: tetto tentativi → niente promozioni oltre 3, wake failed, task blocked
- [x] T5 modulo `orphan-deferred-promotion.ts`
- [x] T6 integrazione recovery + heartbeat
- [x] T7 test mirati e suite dei file toccati su agenzia-build
- [x] T8 test (KO QA): sweeper A fermo tra wake failed e blocco → riassegnazione e secondo sweeper aspettano il lock
- [x] T9 test (KO QA): riassegnazione a B prima del lock → A non blocca, wake di A cancellata
