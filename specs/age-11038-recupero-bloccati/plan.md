# Piano
- Nuovo modulo `server/src/services/recovery/blocked-stale-recovery.ts`: funzione pura `classifyBlockedIssue` + `reconcileBlockedStaleIssues(db, deps, opts)`.
- Throttle e idempotenza senza nuove tabelle: record `activity_log` con azione `issue.blocked_stale_recovery_emitted`; una query per giro sui task candidati.
- Una query per i task `blocked` con agente (ordinati per `blockedTransitionAt`), una per le relazioni+stato dei bloccanti, una per interazioni/approvazioni pendenti, una per il throttle. Nessuna transazione.
- A usa `issueService.update(status: "todo")` (azzera descrittore e `blockedTransitionAt`) + commento di sistema + wake.
- Registrazione in `recovery/service.ts`, `heartbeat.ts`, giro periodico in `index.ts`.
- Reasons B/C aggiunte a `DEPENDENCY_BLOCKED_INTERACTION_WAKE_REASONS`.
- Test: embedded postgres come `backlog-blocker-alarm.test.ts` + test unitari del classificatore.
