# AGE-6398 · Limite globale delle run Paperclip

## Specify
- Un tetto N alle run `running` di tutta l'istanza (tutti gli agenti, tutti i processi server sullo stesso database).
- N in `instance_settings.general.maxGlobalRunningRuns`, intero 1..64, iniziale 12; valori fuori intervallo letti come 12.
- Il limite per agente (`maxConcurrentRuns`) resta.
- Cambiare N non interrompe run già `running`: abbassarlo blocca solo nuove ammissioni.
- Quando uno slot si libera si promuove al massimo il numero di slot liberi; le `queued` restano in coda.
- Ordine fra agenti: priorità del task, poi età; una testa in coda da oltre 15 minuti passa davanti (anti-starvation); un claim per agente per giro.

## Clarify (decisioni del lead, AGE-6392)
- N=12; impostazione persistita nel DB, leggibile; protocollo unico transazionale con lock condiviso nel DB.
- Nessuna transazione aperta durante l'esecuzione.

## Plan
- `server/src/services/heartbeat/global-run-admission.ts`: `pg_advisory_xact_lock` su chiave fissa, lettura di N, `count(*)` delle `running`, esito.
- Chiamata dentro ogni transazione di claim prima dell'update condizionale `queued→running`:
  claim ordinario, due percorsi delle code di commenti (prima che la wake passi a `claimed`), review nativa (prima del lock di esecuzione).
- Promozione globale in `queue.ts`: `startNextQueuedRunForAgent` cede il posto se altri agenti sono davanti, poi una passata globale single-flight; `resumeQueuedRuns` (avvio e recupero) usa la stessa passata.
- Indice parziale `heartbeat_runs(status, created_at) where status in ('queued','running')` (migrazione 0336).
- Percorsi `→running` non coperti di proposito: ri-ammissione di finalizzazione/copyback e reattach dopo riavvio (`native-restart-recovery`, `native-finalization-reconciler`, `native-workspace-export-*`, `accept_replacement_turn`). Partono da `running`/`failed`/`succeeded` di una run già ammessa, non da `queued`: non creano lavoro nuovo e bloccarli perderebbe il risultato.

## Tasks
1. Schema e tipi condivisi, visibilità, normalizzazione nel servizio (test di validazione 1..64).
2. Modulo di ammissione + integrazione nei quattro claim.
3. Promozione globale e ordinamento.
4. Test d'integrazione su Postgres: 17 agenti/N=12, due istanze, riavvio, N abbassato, lock rilasciato al commit, review nativa rifiutata.

## Analyze
- Lock preso per ultimo, dopo i lock di riga già tenuti dalla transazione di claim; dopo il lock si scrivono solo righe già bloccate: niente ordine inverso fra transazioni di ammissione.
- Il lock vive fino al commit della breve transazione di claim; `executeRun` parte dopo il commit.

## Revisione QA (KO del 2026-12-04, commit 90a97f4)

1. Impostazioni: la pagina General mostra «Global running runs limit» con il valore corrente, campo 1..64 e Salva (disattivato fuori intervallo); test UI in `InstanceGeneralSettings.test.tsx`.
2. Scansione della coda: le teste per agente si leggono in SQL con `GROUP BY agente, priorità` e `min(created_at)`, escludendo in SQL gli agenti che non hanno potuto fare claim. Le righe sono limitate da agenti × priorità, non dal backlog. Il risultato è identico al calcolo precedente: dentro un gruppo la run più vecchia ha sempre il rango migliore. Test di regressione: 1.001 queued di un agente saturo + 1 queued di un agente libero → partono entrambi.
3. Corpo della PR senza firma.
