# Plan

- `services/issue-blocker-cancelled-wakeups.ts`: motivo, etichetta, chiave di idempotenza,
  payload, ricerca di una wake già presente, `planIssueBlockerCancelledWakes` (dedup per
  dipendente e verso le wake esistenti).
- `services/issues.ts`: `listBlockedDependentsForCancelledBlocker(blockerId)`: blocker deve essere
  `cancelled`; join `issue_relations` → `issues` con company uguale su relazione e dipendente,
  `type = blocks`, `status = blocked`, `assigneeAgentId` non nullo, `conversationAgentId` nullo.
- `routes/issues.ts`: `becameCancelled` nei due percorsi (PATCH e commento con decisione), subito
  dopo `becameDone`; le wake passano dalla stessa mappa `addWakeup` (una per agente e issue).
- Test: servizio su Postgres embedded (positivo, relazione conservata, negativi); route con
  mock (una wake per dipendente, già annullato, wake esistente, nessun dipendente).
