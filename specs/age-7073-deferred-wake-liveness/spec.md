# AGE-7073 · Wake differita viva solo con holder o se recente

## Specify

Una wake in `deferred_issue_execution` resta parcheggiata finché il run che tiene il lock del task
(holder) termina e la promuove. Se l'holder non c'è più (riavvio, race, riassegnazione) la wake
resta orfana per sempre. Oggi tre punti la contano comunque come percorso di esecuzione vivo:

- `services/recovery/service.ts` `hasActiveExecutionPath` (usato da `reconcileStrandedAssignedIssues`);
- `services/recovery/issue-graph-liveness.ts` `hasActiveExecutionPath` (liveness del grafo);
- `services/task-watchdogs.ts` classificatore del sottoalbero (`TASK_WATCHDOG_WAKE_REQUEST_STATUSES`).

Caso reale AGE-6889: un'assegnazione fusa in una wake orfana ha tenuto il task fermo 8 ore senza
recupero.

Requisiti:

1. R1 — Criterio unico (funzione pura condivisa): una wake differita è percorso vivo solo se
   a) esiste un run `queued`, `running` o `scheduled_retry` della stessa company sullo stesso task
   (holder), oppure b) la wake è stata creata da meno di 10 minuti.
2. R2 — Company e task della wake devono coincidere con quelli del task valutato.
3. R3 — Se il task ha un agente assegnatario, la wake differita di un altro agente (ex-assegnatario)
   non è percorso vivo, nemmeno se recente o con holder: alla promozione non diventa lavoro
   dell'assegnatario attuale.
4. R4 — Un holder `queued`/`scheduled_retry` di un agente diverso dall'assegnatario non è valido
   (la coda lo cancella al primo wake, `heartbeat/queue.ts`); un holder `running` è valido per
   qualunque agente, perché al termine rilascia il lock e promuove le wake differite.
5. R5 — Wake `queued`/`claimed` e run attivi restano percorsi vivi come oggi.
6. R6 — I tre punti usano lo stesso criterio.

## Clarify

- Età: `createdAt` della wake (in liveness del grafo l'input `createdAt` è già `requestedAt`, uguali
  alla creazione). Età sconosciuta = non recente (si preferisce un recupero in più a un task fermo).
- Task senza agente assegnatario (utente o nessuno): R3 e il filtro agente di R4 non si applicano.
- Fuori ambito: controllo delle recovery action (`service.ts` ~3430) e gli altri consumatori di
  `deferred_issue_execution` (chat, slack, dipendenze): non decidono il recupero dei task fermi.

## Analyze

- R1–R4 → `recovery/deferred-wake-liveness.ts` + test unitari.
- R1/R6 su recovery → test d'integrazione `reconcileStrandedAssignedIssues` (embedded Postgres).
- R1/R6 su grafo → test `issue-liveness.test.ts`.
- R1/R6 su watchdog → test `task-watchdogs-classifier.test.ts`.
