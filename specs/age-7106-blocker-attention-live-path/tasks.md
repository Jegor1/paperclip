# Tasks

- [ ] T1 test di regressione: anello finale `todo`, `in_progress`, `in_review` assegnato a persona, sola wake differita orfana → non covered, `blockingTreeLive` falso
- [ ] T2 test positivi: run queued/running valido, wake queued valida, differita con holder vivo → covered e `blockingTreeLive`
- [ ] T3 test negativi: run/wake di altro task, altra company, ex assegnatario → non covered
- [ ] T4 test attese esplicite: persona, approvazione, recupero aperto → `explicit_wait`, non covered
- [ ] T5 tipi condivisi (`explicit_wait`, `waitingBlockerCount`)
- [ ] T6 `listIssueBlockerAttentionMap`: query e classificazione
- [ ] T7 etichetta UI
- [ ] T8 test mirati verdi su agenzia-build
