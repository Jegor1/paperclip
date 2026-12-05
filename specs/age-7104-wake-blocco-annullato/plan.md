# Plan

- `services/issue-blocker-cancelled-wakeups.ts`: motivo, etichetta, chiave di idempotenza,
  payload, ricerca di una wake già presente, `planIssueBlockerCancelledWakes` (dedup per
  dipendente e verso le wake esistenti) e `wakeCancelledBlockerDependents` (planning + wake).
- `services/issues.ts`: `listBlockedDependentsForCancelledBlocker(blockerId)`: blocker deve essere
  `cancelled`; join `issue_relations` → `issues` con company uguale su relazione e dipendente,
  `type = blocks`, `status = blocked`, `assigneeAgentId` non nullo, `conversationAgentId` nullo.
- `services/issues.ts`, `update`: se lo stato passa da non `cancelled` a `cancelled`, azione
  post-commit `wake_cancelled_blocker_dependents`; `executeIssuePostCommitActions` la esegue con
  `heartbeat.wakeup` (dedup per blocker nella stessa coda). Punto unico per tutti i percorsi.
- `native-runtime/status-decision-committer.ts`: passa la coda post-commit a `update` e la esegue
  dopo il commit (prima veniva scartata).
- Nessuna logica nella route: PATCH e commento con decisione passano da `update`.
- Test: Postgres embedded con heartbeat simulato: `update` diretto, transazione del chiamante
  (wake solo dopo il commit), annullo a cascata del tree hold, negativi, wake già presente.
