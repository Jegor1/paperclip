# AGE-8749 · Riconciliare automaticamente lo stop pulito senza azioni pendenti

## Specify

Dati reali (API, 8/12): i 10 task bloccati con causa `legacy_execution_requires_reconciliation`
(AGE-2706, 4326, 5208, 4551, 1494, 2774, 6362, 3511, 1675, 5297) **non** vengono dal riavvio delle 05:08.
In ogni caso il blocker effettivo è un run che non è mai arrivato al provider:
- 8 run `cancelled/legacy_disposition_repair_suppressed` (gate finale di dispatch, `heartbeat.ts`
  `legacyRepairDispatchBlock`): pid nullo, `lastOutputSeq=0`, nessun evento adapter/provider.
- 2 run `cancelled/issue_dependencies_blocked` (gate dei retry): mai avviati.

`legacyExecutionNeedsReconciliation` li classifica come "esito ignoto", quindi
`settleUnrecoverableExecutions` risolve l'azione come `blocked` (replay bloccato).

C'è un secondo caso, di prodotto: lo stop pulito del server. `drainRunningRunsForShutdown` porta il run a
`interrupted/server_shutdown_interrupted` prima che l'adapter ritorni, e `run-completion` scarta la scrittura
tardiva. La prova dell'adapter (`executionRecovery.actionOutcomes=settled`, `executionCancellation`
acknowledged) va persa e `enqueueProcessLossRetry` crea la hold.

Requisiti:
1. R1: un run annullato da quei due gate si considera non avviato solo se mancano tutte le tracce
   di esecuzione (processo, output, sessione, eventi adapter/provider/tool/source, lease non rilasciate o
   cleanup fallito, finalizzazione coordinatore, restore workspace fallito) e se `issueId` coincide con lo
   snapshot. In quel caso non si crea la hold, e le hold storiche smettono di bloccare (la riga resta per audit).
2. R2: lo stop pulito del server riprende senza sblocco umano solo se ci sono tutte e quattro le condizioni:
   origine (`interrupted` + `server_shutdown_interrupted`, CAS del drain), processo terminato
   (`providerStopped`, cancellation `acknowledged` e non `forced`), stato effetti/azioni (`actionOutcomes=settled`,
   nessuna lease o cleanup o finalizzazione pendente) e proprietà (scrittura della prova solo con CAS sul run
   `interrupted/server_shutdown_interrupted/legacy`).
3. R3: qualsiasi esito incerto, lease attiva o azione pendente mantiene la hold e non ripete effetti.
4. R4: nessuno sblocco manuale. I 10 task si sbloccano col rilascio, grazie all'esclusione retroattiva.

## Clarify
- D1: proposta al lead nel commento del task (opzione A). L'opzione B (sblocco per età o errorCode) è scartata.
- Lo stato `blocked` dell'issue lo imposta il recovery dei task arenati (stranded). Resta fuori da questo
  task e serve una decisione del lead.

## Analyze
R1, R3 → `server/src/__tests__/heartbeat-clean-stop-reconciliation.test.ts` (embedded Postgres).
R2 → stesso file, più `legacy-execution-recovery.test.ts` e `heartbeat/recovery.test.ts` (drain + retry).
