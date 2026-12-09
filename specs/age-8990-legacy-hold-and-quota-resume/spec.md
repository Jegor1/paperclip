# AGE-8990 · Ripresa automatica dopo quota e run legacy interrotti

## Specify

Dopo la PR #71 (AGE-8770) due famiglie di task restano ferme in produzione
(controllo dell'8/12, 15:40 UTC):

1. **Run legacy interrotti** (`interrupted`, `orphaned_running_run` o
   `server_shutdown_interrupted`, `runtimeMode = legacy`, nessun lock, nessun
   successore). Esempi: AGE-6734, 6749, 6760, 6766, 5803.
2. **Quota del fornitore** (`failed`, `provider_quota`): 70 `in_progress` e
   9 `todo` non ripartono quando la quota torna.

### Causa verificata

- Percorso 1. La sweep crea la hold `legacy_execution_requires_reconciliation`
  di proprietà della board. `settleUnrecoverableExecutions` la annulla come
  «conversazione obsoleta» (`resolved/cancelled`) senza svegliare nessuno. Da
  quel momento `hasLegacyExecutionHold` trova la hold in qualunque stato, quindi
  la sweep salta il task (`legacy_execution_hold`) a ogni passata. Prova reale:
  AGE-6734 ha più di 20 hold annullate per il run `3b614464…`, l'ultima alle
  05:08 dell'8/12. Il task ha `executionBlocker = null` e
  `activeRecoveryAction = null`.
- Percorso 2. `legacyExecutionNeedsReconciliation` restituisce true per ogni run
  legacy fallito senza prova di bootstrap. Restituisce true anche quando i retry
  sono 2 o più. Il ramo hold della sweep viene prima del ramo quota, quindi la
  quota non arriva mai al monitor. Per i `todo`,
  `scheduleProviderQuotaRecoveryMonitor` restituisce sempre null, perché il
  monitor vale solo per `in_progress` e `in_review`. Esempio: AGE-7556 (`todo`,
  run `failed provider_quota`, nessuna hold).

### Requisiti

- R1. Un run legacy interrotto per arresto del processo (`orphaned_running_run`,
  `server_shutdown_interrupted` o `process_lost`), senza successore, senza lock
  di un altro run, con assegnatario invocabile e senza danni al workspace, va
  affidato all'**assegnatario**. La hold diventa `resolved / handed_back` con
  owner `agent` e prova `assigneeReconciliation`. Si accoda **una** wake
  `issue_execution_reconciliation_needed`, con chiave di idempotenza per run e
  senza `retryOfRunId`: è un turno nuovo che riconcilia e non rigioca la vecchia
  esecuzione.
- R2. R1 vale per le hold appena create nella stessa passata e per quelle
  storiche, annullate o attive, che puntano allo stesso run.
- R3. Una seconda passata non accoda altre wake per lo stesso run. Dopo 3
  affidi in 24 ore per lo stesso task, la hold resta alla board (budget contro i
  crash in loop).
- R4. Restano alla board, come oggi: danni al workspace (restore unsafe o
  recupero file), run `failed`/`timed_out`/`cancelled` con esito incerto, review
  `in_review` e assegnatario non invocabile.
- R5. Un run legacy `failed` con famiglia `provider_quota` non apre una hold di
  riconciliazione. Una hold legacy già esistente sullo stesso run viene chiusa
  come `handed_back` (owner `system`). Si passa al ramo quota.
- R6. Quota su `in_progress`: monitor esistente (`nextCheckAt` = reset del
  fornitore oppure backoff di 1 ora). Quota su `todo`: run `scheduled_retry`
  `provider_quota_recovery` con lo stesso backoff, uno solo per task.
- R7. Quando il retry fallisce ancora per quota, il nuovo run ripete il ciclo:
  altri tentativi con backoff finché la quota torna, poi il task riparte da solo.

## Clarify

- D: «Riconciliazione dell'assegnatario» richiede l'API `executionReconciliation`?
  R: No, quell'API è riservata alla board. L'agente riceve un turno nuovo con
  `legacyExecutionReconciliation` nel contesto e verifica lo stato reale (repo,
  commenti, PR) prima di proseguire. Nessun prompt viene rigiocato.
- D: Riprovare la quota viola la protezione anti-replay?
  R: No. Lo scheduler limitato riprova già la quota con la stessa sessione. Il
  rifiuto per quota è una mancata ammissione del fornitore, e il successore è
  un turno di continuazione, non la ripetizione di azioni.
- D: Backoff esponenziale?
  R: No. Backoff fisso: il reset del fornitore se leggibile, altrimenti 1 ora
  (`PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS`, già in uso).
