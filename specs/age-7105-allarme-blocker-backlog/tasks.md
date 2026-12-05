# AGE-7105 · Tasks

- [x] T1 Test del trigger `backlog_entered_at` (rosso), migrazione e schema (verde).
- [x] T2 Test del passaggio: soglia 3 h, wake con ID blocker e motivo (rosso).
- [x] T3 Test: secondo passaggio senza doppioni, nuovo episodio di nuovo segnalato (rosso).
- [x] T4 Test: nessuna wake fuori company o senza agente (rosso).
- [x] T5 Modulo `backlog-blocker-alarm.ts` fino al verde di T2-T4.
- [x] T6 Collegamento in `recoveryService`, `heartbeatService` e giro periodico di `index.ts`.
- [x] T7 Test mirati verdi su agenzia-build (10/10); typecheck di `packages/db` verde; tsc completo del server ucciso per memoria nel container da 6 GB (noto, AGE-6934).

## Analyze

- Copertura: R1→T1, R2/R3→T2, R4→T3, R5→T4 (pausa dell'albero coperta dal riuso della guardia
  esistente), R6→T5.
- Rischio: il trigger gira su ogni scrittura di `issues`; il corpo è un confronto di due campi, nessuna
  query.
- Rischio: la colonna nuova compare nelle `select()` intere; i tipi condivisi non la espongono all'API.

## Decisioni emerse in implementazione

- Il cancello delle dipendenze in `heartbeat/queue.ts` scarterebbe la wake (il dipendente ha un blocco
  aperto). Il motivo `issue_blocker_backlog_stale` entra in `DEPENDENCY_BLOCKED_INTERACTION_WAKE_REASONS`
  e la wake porta il `commentId` dell'avviso, quindi gira come interazione limitata. Pause e ownership
  restano sull'insieme di prima.
- L'episodio viene registrato in activity log prima della wake: una wake rinviata o fallita non genera un
  secondo commento al giro dopo.
- Revisione QA (KO 1, AGE-7105): la wake accodata scrive un secondo marcatore
  `issue.blocker_backlog_alarm_wake_queued`; la query esclude in SQL gli episodi con quel marcatore prima
  del limite di 200, così la 201ª relazione arriva al giro dopo. Una wake nulla o fallita resta candidata e
  si ritenta riusando il commento già scritto (nessun secondo commento).
- [x] T8 Test: 201 dipendenti su tre giri (200 + 1 + 0); wake nulla, poi errore, poi accodata con un solo
  commento. Test mirati verdi su agenzia-build (12/12).
- Trigger e backfill troncano ai millisecondi, così la chiave d'episodio è identica tra JS e Postgres.
