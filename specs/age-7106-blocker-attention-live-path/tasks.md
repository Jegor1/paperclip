# Tasks

- [x] T1 test di regressione: anello finale `todo`, `in_progress`, `in_review` assegnato a persona, sola wake differita orfana → non covered, `blockingTreeLive` falso
- [x] T2 test positivi: run queued/running valido, wake queued valida, differita con holder vivo → covered e `blockingTreeLive`
- [x] T3 test negativi: run/wake di altro task, altra company, ex assegnatario → non covered
- [x] T4 test attese esplicite: persona, approvazione, recupero aperto → `explicit_wait`, non covered
- [x] T5 tipi condivisi (`explicit_wait`, `waitingBlockerCount`)
- [x] T6 `listIssueBlockerAttentionMap`: query e classificazione
- [x] T7 etichetta UI
- [x] T8 test mirati verdi su agenzia-build

## Revisione QA (KO gravità 2)

- [x] T9 la catena si attraversa fino all'anello finale: un run vivo su un anello intermedio non copre un finale fermo (`classifyPath`, `pathHasLiveWork`); test con run solo sull'intermedio
- [x] T10 run corrente valido solo se `contextSnapshot.issueId` è uguale al task; test con contesto vuoto
- [x] T11 wake differita valida solo con holder vivo, senza la tolleranza di freschezza del criterio condiviso; test con differita orfana di 1 minuto
- [x] T12 etichetta `explicit_wait` valida per ogni origine (persona, approvazione, interazione, recupero); test dedicati in `StatusIcon.test.tsx`
