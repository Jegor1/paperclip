# AGE-6911 · Chiudere i buchi del recupero interno

Origine: diagnosi AGE-6898. Quattro task sono rimasti fermi perché un percorso interno di recupero non li
raccoglie: AGE-5208, AGE-6763, AGE-4086, AGE-1953. Questa spec descrive causa, stati, invarianti ed esito
atteso di ciascun caso. I test (`server/src/__tests__/recovery-gaps.test.ts`, `escalation-recovery-gaps.test.ts`,
`recovery-actions-projection.test.ts`) sono scritti prima del codice e verificano gli esiti qui elencati.

## Base

Build effettivo: dist npm `paperclipai` 2026.1023.0 con le patch a mano AGE-5847 (`escalation-recovery`,
`ai-connection-recovery`). Il fork parte da `origin/develop` più i quattro commit AGE-5847
(7a2e5df5d, b5da63931, 07e6dd11c, 1fe060499), identici al ramo live.

## Invarianti (valgono per tutti e quattro i casi)

- **I1 · Nessun replay di esiti incerti.** Un'azione il cui esito sul provider è incerto non viene mai rilanciata da
  un percorso automatico. Un `automaticRecovery.replay = "blocked"` si toglie solo con una prova di non avvio (I2)
  o con la risoluzione esplicita di un operatore.
- **I2 · Prova di non avvio.** Unica prova ammessa: la run indicata dall'azione è terminale e ha
  `resultJson.executionRecovery.providerWorkStarted === false` oppure `usageJson.accountingProviderWorkStarted === false`
  (gli stessi segnali che la contabilità già usa). L'assenza di un segnale non è una prova: vale "incerto".
- **I3 · Escalation al responsabile, non alla board.** Un esito incerto va al primo agente invokabile della catena
  `reportsTo` dell'assegnatario, con un'azione di recupero intestata a lui e un risveglio con idempotency key.
  Se la catena non ha agenti invokabili l'azione resta visibile alla board (ultima istanza), mai persa.
- **I4 · Idempotenza.** Ogni passaggio scrive un marcatore nell'evidenza dell'azione (`gapEscalation`, `gapRelease`)
  e usa una idempotency key per il risveglio: un secondo giro sullo stesso stato non scrive e non sveglia nulla.
- **I5 · Visibilità.** Tutto ciò che blocca l'esecuzione (`getExecutionBlocker`) compare in `GET /issues/:id/recovery-actions`.
- **I6 · Limiti di carico.** Un massimo di task per giro, un risveglio per agente, cursore e `dryRun`, come
  `escalation-recovery`. Nessun timer esterno: il giro è periodico nel server, accanto a `escalation-recovery`.
- **I7 · Dati e credenziali.** Il codice non legge né scrive credenziali; scrive solo `issue_recovery_actions`,
  commenti di sistema e attività del task interessato.

## Caso 1 · AGE-5208 — blocco legacy visibile sul task, assente da `/recovery-actions`

- **Causa.** L'azione `legacy_execution_requires_reconciliation` è `resolved` ma ha `automaticRecovery.replay = "blocked"`.
  `getExecutionBlocker` la conta come blocco (`executionBlockerPredicate` include le azioni risolte con replay bloccato),
  ma la rotta mostra gli hold risolti solo se sono di ripristino workspace (`workspaceRestoreRecovery.schema`). Il task
  riporta il blocco, la lista è vuota e nessuno può risolverlo.
- **Stati.** hold nascosto → (prova di non avvio) rilasciato · (esito incerto) inoltrato al responsabile, hold intatto.
- **Esito atteso.**
  - E1a. La rotta restituisce ogni hold che `executionBlockerPredicate` vede, non solo quelli di workspace.
  - E1b. Hold con prova I2: azione `false_positive`, `replay = "allowed"`, evidenza `gapRelease`, attività `issue.recovery_action_resolved`;
    il blocco sparisce da `getExecutionBlocker`. Nessun risveglio del provider: il task torna eseguibile col percorso normale.
  - E1c. Hold senza prova: replay resta `blocked`; evidenza `gapEscalation` con il responsabile; un commento di sistema e un
    risveglio al responsabile (`recovery_gap_escalated`, key `recovery_gap:<azione>`). Secondo giro: nessuna scrittura.

## Caso 2 · AGE-6763 — `blocked` per budget di retry esaurito senza azione di recupero

- **Causa.** `escalateStrandedAssignedIssue` porta il task in `blocked` con il commento "bounded retry budget is spent"; se
  l'azione non è stata scritta (o è stata risolta) il task resta `blocked` senza azione attiva: nessun percorso lo vede.
- **Stati.** blocked senza azione → azione intestata al responsabile (o alla board se manca) → risolta da chi decide.
- **Esito atteso.**
  - E2a. Task `blocked`, assegnato ad agente, senza blocker aperti, senza interazione in attesa, senza azione attiva, con ultimo
    commento di sistema "retry budget" e nessun commento di persona dopo: nasce un'azione attiva `ownerType = agent` verso il
    responsabile, `returnOwnerAgentId` = assegnatario, evidenza `outcomeUncertain` se la run non ha prova I2, risveglio con
    key `recovery_gap_owner:<task>:<commento>`.
  - E2b. L'azione ha `wakePolicy.type = "gap_owner"`: `reconcileActiveRecoveryActions` la salta, quindi nessun replay automatico.
  - E2c. Secondo giro: nessuna nuova azione, nessun nuovo risveglio. Task con blocker aperto, in pausa o con commento di
    persona: non toccato.

## Caso 3 · AGE-4086 — azione board attiva, commento di blocco con prefisso non riconosciuto

- **Causa.** `classifyEscalation` riconosce solo tre prefissi. Il commento del ramo `in_progress` ("Paperclip retried this
  issue's run after it ended without finishing, but the bounded retry budget is spent…") non è nell'elenco: il task resta
  per sempre con l'azione alla board e nessun riavvio.
- **Stati.** azione board non classificata → (prova I2) riavvio come `retried_run` · (altrimenti) azione passata al responsabile.
- **Esito atteso.**
  - E3a. Nuovo prefisso `retried_run` in `ESCALATION_COMMENT_PREFIXES` (con il test di concordanza con `service.ts`).
  - E3b. `retried_run` riparte da solo solo con prova I2 sulla run dell'azione; senza prova l'escalation non lo tocca.
  - E3c. Qualunque azione board `stranded_assigned_issue`/`deliberate_wait_without_target` ancora non classificata (o
    `retried_run` senza prova) dopo 30 minuti, senza commenti di persona: l'azione passa al responsabile (owner agente,
    `previousOwner`/`returnOwner` = assegnatario, `gapEscalation`), con commento e risveglio. Dopo il passaggio
    `escalation-recovery` non la riguarda più (richiede owner board): nessun replay.

## Caso 4 · AGE-1953 — azione ferma dopo una run successiva riuscita

- **Causa.** L'azione è attiva e il task `blocked`, ma l'assegnatario ha poi completato una run `succeeded`: il lavoro è
  andato avanti, il blocco è vecchio. Nessun percorso confronta l'azione con la run successiva.
- **Stati.** azione stale → chiusa `restored`, task `todo`, assegnatario risvegliato.
- **Esito atteso.**
  - E4a. Nuovo tipo `stale_after_success` in `escalation-recovery`: azione board attiva + run `succeeded` dell'assegnatario sul
    task con `finishedAt` successivo all'azione (e all'ultimo commento di blocco) → ripartenza immediata (attesa 0, una volta),
    stesse guardie degli altri tipi (assegnatario invokable, nessun lavoro vivo, nessun blocker, budget, nessun commento di persona).
  - E4b. Run successiva non riuscita, o precedente all'azione: nessuna ripartenza.
  - E4c. Idempotenza: key `escalation_recovered:<task>:<tentativo>`; il secondo giro non trova più l'azione.

## Come gli esiti incerti arrivano al responsabile

Casi 1, 2 e 3 senza prova I2 → azione/hold con `gapEscalation.to = <responsabile>` → commento di sistema sul task + risveglio al
responsabile (`recovery_gap_escalated`/`recovery_gap_owner`) con key fissa. Il task non viene risvegliato né riportato a `todo`;
l'assegnatario non riparte. Un hold con replay bloccato si chiude solo con `POST /issues/:id/recovery-actions/resolve` (già
board-only, esito `restored`), ora raggiungibile perché visibile (E1a).

## Fuori da questo giro

- Marcatore "provider non avviato" per l'adapter opencode-locale: oggi AGE-4086 passa al responsabile perché manca il segnale.
- Risoluzione dei replay bloccati da parte di un agente: resta board-only.
