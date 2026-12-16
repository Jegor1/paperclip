# AGE-8347 · Nessun nuovo blocco da task umano verso task agente

Padre: AGE-8326 (decisione tecnica, punto 1 del contratto).

## Specify
- Un arco `blocks` da un task assegnato a un utente (assigneeUserId, nessun agente) verso un task con
  assigneeAgentId viene rifiutato con 422 `human_blocker_for_agent_task`, in modo transazionale, su:
  creazione (`blockedByIssueIds`), figlio con `blockParentUntilDone`, PATCH di `blockedByIssueIds`,
  riassegnazione del bloccante da agente/nessuno a utente quando blocca task agenti non chiusi.
- Gli archi storici restano finché non li converte la migrazione di AGE-8326: un PATCH che ripete un
  blocco umano già esistente passa.
- Un agente che crea via API generica (create, children, accepted-plan-decompositions) un task assegnato
  a un utente riceve 422 `human_request_requires_formal_flow` con il rinvio all'interazione formale.
- Il board continua a creare task umani che non bloccano agenti.

## Clarify
- «Umano» = assigneeUserId valorizzato e assigneeAgentId nullo.
- Riassegnazione: controllata solo sul bloccante (come da task); i dipendenti chiusi (done/cancelled) non contano.
- Fuori perimetro: PATCH di un agente che riassegna un task esistente a un utente (restituzione al richiedente);
  riassegnazione del dipendente da utente ad agente con blocchi umani storici (li tratta la migrazione).

## Plan
- `services/issues.ts`: controllo in `syncBlockedByIssueIds` (dopo i lock FOR UPDATE), pre-controllo in
  `createChild` prima dell'insert, controllo dopo l'UPDATE in `update` per la riassegnazione.
- `routes/issues.ts`: `assertAgentNotCreatingHumanTask` nei tre punti di creazione.
- Test API su Postgres embedded: `server/src/__tests__/human-blocker-gate-routes.test.ts`.

## Tasks
1. Test rossi (6 falliscono su develop, i 2 casi consentiti passano). ✔
2. Implementazione, test verdi 8/8. ✔
3. Regressione sui test issue + typecheck.

## Analyze
- Transazionalità: create/update/sync girano in transazione; il figlio è rifiutato prima dell'insert.
- Concorrenza: sync blocca bloccante e dipendente FOR UPDATE; l'UPDATE della riassegnazione tiene il lock di riga.
