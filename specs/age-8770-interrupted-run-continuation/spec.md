# AGE-8770 · Continuazione dei giri interrotti al riavvio

## Specify

Un task assegnato e `in_progress` può restare senza percorso di esecuzione dopo
`interrupted`, `orphaned_running_run` o `process_lost`. Lo sweep può contarlo come
`skipped` per sempre quando il retry del giro precedente non produce un successore.

Requisiti:
1. Un giro interrotto per riavvio con task ancora ammissibile genera una nuova
   wake di continuazione, una sola volta, dopo il rilascio del lock.
2. La wake è una nuova ammissione del task con il contesto del giro interrotto;
   non esegue nuovamente il processo precedente. Stop, pause, budget, attese
   deliberate, dipendenze e cambi di assegnatario continuano a prevalere.
3. La terminalizzazione di un run orfano attiva la riconciliazione mirata dello
   stesso task nella passata corrente, dopo la pulizia del lock.
4. Ogni skip dello sweep incrementa un motivo nominato e il log riporta i
   conteggi per motivo a ogni passata.
5. Se l'esito legacy richiede ancora una decisione sulla sicurezza del replay
   o sul ripristino del workspace, la hold esistente resta autorevole.

## Clarify

- AGE-8748 ha già introdotto il drain prima del riavvio. Questo lavoro recupera
  i casi residui e storici, senza cambiare il drain.
- AGE-8750 riguarda le automazioni e i blocchi della riconciliazione: qui si
  modificano solo le wake dei task assegnati e i log dello sweep.
- La nuova wake dopo un retry rifiutato è ammessa solo quando il lock del giro
  interrotto è cambiato; outbox, handoff, gate del task e altri rifiuti restano
  proprietari del successore. La wake conserva il budget dei retry già speso.
- La passata mirata dopo un orfano conserva il cutoff del worktree e non avvia
  il settlement delle conversazioni esterne. I suoi skip sono loggati per motivo.
- Il controllo in produzione richiede il rilascio del fork e l'osservazione di
  AGE-6734, AGE-6764, AGE-6749, AGE-5803, AGE-6766 e AGE-6760.
