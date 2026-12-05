# AGE-7105 · Piano

## Dati

- Migrazione `0336_issue_backlog_entered_at.sql`: colonna `issues.backlog_entered_at`, valore iniziale
  `updated_at` per i task già in backlog, trigger `BEFORE INSERT OR UPDATE` che la imposta a `now()`
  all'ingresso in backlog (se chi scrive non la passa), la conserva finché resta in backlog e la
  azzera all'uscita. Il trigger copre ogni percorso di scrittura, non solo `issueService.update`.
- `packages/db/src/schema/issues.ts`: campo `backlogEnteredAt`.

## Passaggio periodico

- Nuovo modulo `server/src/services/recovery/backlog-blocker-alarm.ts`:
  `reconcileBacklogBlockerAlarms(db, deps, { now, companyId })`.
  - Una query: `issue_relations (blocks)` ⨝ blocker (`backlog`, `backlog_entered_at <= now - 3h`, stessa
    company) ⨝ dipendente (`blocked`, visibile, `assignee_agent_id` non nullo, stessa company) ⨝
    agente assegnato (stessa company del dipendente). Limite di pagina.
  - Chiave episodio `issue-blocker-backlog-stale:<dipendente>:<blocker>:<backlog_entered_at ISO>`.
  - Già segnalato se esiste l'attività `issue.blocker_backlog_alarm_emitted` con quella chiave o una
    wake con quella `idempotencyKey`.
  - Pausa dell'albero sul dipendente: si salta.
  - Altrimenti: commento di sistema sul dipendente (blocker, ore, decisione attesa), wake
    `issue_blocker_backlog_stale` all'assegnatario con `commentId` (il commento entra nel batch della
    wake), attività con la chiave.
- `recoveryService.reconcileBacklogBlockerAlarms` e `heartbeat.reconcileBacklogBlockerAlarms` lo
  espongono; `index.ts` lo chiama nel giro periodico dopo la riconciliazione delle wake di dipendenza.

## Test (TDD, Postgres embedded)

`server/src/__tests__/backlog-blocker-alarm.test.ts`, orologio passato come `now`:
1. trigger: ingresso, permanenza e uscita dal backlog;
2. < 3 h nessuna segnalazione; ≥ 3 h commento + wake con ID blocker e motivo;
3. secondo passaggio senza doppioni; nuovo episodio segnala di nuovo;
4. nessuna wake per dipendente senza agente o con agente di un'altra company.
