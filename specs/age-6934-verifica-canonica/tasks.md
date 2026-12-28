# Task · AGE-6934

Analisi (analyze): requisiti 1-9 della spec coperti da T1-T8; T1 e T5 nascono rossi (TDD).

- [x] T1 Test migrazione e permessi SQL (rosso: colonne e copia dei chiusi mancanti)
- [x] T2 Migrazione 0336 + giornale
- [x] T3 Schema Drizzle `verifica` + export
- [x] T4 `irrigidisci.sql`, `stato_confine`, `LEGGIMI.md`
- [x] T5 Test API (rosso: PATCH prima scrittura oggi passa, decide usa la Map)
- [x] T6 Servizio crea-task + avvio
- [x] T7 issue-verification, issues service, rotte, storico
- [x] T8 Typecheck, test mirati, PR verso develop
- [x] T9 KO QA: test rosso di rollback dopo l'INSERT e di importazione; trigger di nascita; test SQL e API verdi
- [x] T10 KO QA 2 punto 1: Verifica vuota non canonica e non basta per chiudere (dff695d163)
- [x] T11 Strada B: test SQL e API rossi (nascita da crea-task, app 42501), trigger, permessi, server, route, dot-runner
- [x] T12 Test SQL/API eseguiti su agenzia-build (dopo AGE-6990)
- [x] T13 KO QA 3: lettura di crea-task su elenco esplicito con REVOKE prima; test SQL di diniego su `account` e `verification`
- [ ] T14 KO QA 4 (28/12): `stato_confine()` richiede l'INSERT su issues e confronta i privilegi di crea-task con l'elenco; test che esegue `irrigidisci.sql` e poi il gate con il ruolo app reale
