# Tasks

- [x] T1 test unitari del criterio (recente, vecchia senza holder, holder per stato, company/task diversi, ex-assegnatario, holder queued di altro agente)
- [x] T2 modulo `deferred-wake-liveness.ts`
- [x] T3 test liveness del grafo (vecchia senza holder = finding; recente / con holder = nessun finding)
- [x] T4 integrazione nel grafo
- [x] T5 test classificatore watchdog (vecchia senza holder = non live; recente / con holder = live)
- [x] T6 integrazione watchdog (query + classificatore)
- [x] T7 test `reconcileStrandedAssignedIssues` (vecchia senza run = recupero; recente o holder = nessun recupero)
- [x] T8 integrazione `recovery/service.ts`
- [x] T9 test mirati verdi (typecheck completo: OOM nel container di build, delegato alla CI)
