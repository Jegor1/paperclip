# AGE-7069 · Todo assegnato fermo e watchdog silente

## Specify

Caso AGE-6889: todo assegnato a Merge & Deploy (agente idle) dalle 00:05Z alle 08:39Z, senza alcun run.
Il watchdog di AGE-6405, che osserva il sottoalbero di AGE-6889, ha `triggerCount` 0.

Cause nel fork (develop f6cfde16d; in produzione gira il pacchetto npm `paperclipai` 2026.1023.0 con
file dist patchati a mano, `/api/health` riporta 1b4c80381 che non corrisponde al codice eseguito):

- (a) `server/src/services/recovery/service.ts` `hasActiveExecutionPath`: ogni wake
  `deferred_issue_execution` per l'issue conta come percorso attivo, senza limite di età. Una
  deferral è promossa solo quando chi tiene il lock dell'issue lo rilascia; se il titolare è stato
  annullato dal cancello `issue_assignee_changed` e la wake resta orfana, lo sweep
  `reconcileStrandedAssignedIssues` salta l'issue a ogni giro, per sempre.
- (b) `server/src/services/task-watchdogs.ts` `classifyTaskWatchdogSubtree`: appena un'issue
  qualsiasi del sottoalbero ha un run o una wake (`queued`, `deferred_issue_execution`) la
  classificazione è `live` e il watchdog non scatta. Una foglia ferma resta invisibile finché
  c'è altro lavoro vivo, o una wake orfana sulla foglia stessa.

Requisiti:

1. R1 — Un todo assegnato a un agente invocabile, senza run vivo, senza blocker reale né attesa
   pendente, è ridispacciato dallo sweep anche se esiste una wake `deferred_issue_execution`
   più vecchia della finestra di orfanezza (10 min) e nessun run vivo sull'issue.
2. R2 — Una wake `deferred_issue_execution` più recente della finestra, o un run vivo, continuano a
   contare come percorso attivo: nessuna esecuzione duplicata.
3. R3 — Un todo con blocker reale non viene svegliato.
4. R4 — Il watchdog classifica come foglia ferma un todo assegnato che, da almeno 30 min, non ha
   run proprio, blocker, attesa pendente, commento recente né wake recente; la classificazione
   `live` di altri rami non la nasconde.
5. R5 — Una wake recente (< 30 min) sulla foglia, un suo run vivo, un blocker o un'attesa la
   escludono dalle foglie ferme.

## Stati (todo assegnato, agente idle)

| Stato                                        | Percorso attivo? | Esito dello sweep                        |
|----------------------------------------------|------------------|------------------------------------------|
| run vivo (queued/running/scheduled_retry)    | sì               | skipped                                  |
| wake `deferred` < 10 min                     | sì               | skipped                                  |
| wake `deferred` ≥ 10 min, nessun run vivo    | no (orfana)      | dispatch (assignment/recovery)           |
| blocker reale / attesa pendente              | no               | skipped (nessuna sveglia)                |
| tentativi di recupero esauriti               | no               | escalation → `blocked` con avviso        |

## Invarianti di idempotenza

- I1 — Dopo un dispatch esiste un run vivo o una wake `queued`; il giro successivo trova un
  percorso attivo e salta. Mai due run vivi per la stessa issue (test «is idempotent»).
- I2 — La finestra di orfanezza dipende solo da `agent_wakeup_requests.created_at`; la
  classificazione non scrive stato.
- I3 — Il classificatore del watchdog non scrive nulla; la deduplica resta sul `stopFingerprint` e
  su `lastReviewedFingerprint`: la stessa foglia ferma non apre una seconda revisione.

## Percorso di escalation

1. Giro periodico (~1/min, single-flight): `reconcileStrandedAssignedIssues` ridispaccia il todo
   orfano (R1).
2. Se il dispatch si ripete senza esito (retry esauriti) lo sweep porta l'issue a `blocked` con
   l'avviso «No live execution path» (percorso esistente).
3. In parallelo, dopo 30 min senza percorso proprio, il watchdog classifica la foglia come ferma
   anche se altri rami sono vivi e apre la revisione del watchdog (R4), con fingerprint
   anti-duplicato.

## Fuori ambito

Rilascio e prova reale restano criteri di AGE-6898. Il backstop delle dipendenze risolte
(`reconcileResolvedDependencyWakeBackstop`, solo issue `blocked`, limite 500) non è modificato.
