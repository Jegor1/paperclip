# Verifica separata (AGE-5947, AGE-5536, AGE-6934)

La Verifica di un task non sta più solo nella descrizione: la copia che conta è in `verifica.issue_verifiche`,
nasce con il task (trigger nella stessa transazione) e la cambia solo la sessione Postgres `paperclip_crea_task`.

## Cosa c'è

| oggetto | cosa fa |
|---|---|
| `src/migrations/0335_issue_verifica_separata.sql` | schema `verifica`, tabelle, trigger, copia delle Verifiche dei task aperti, elenco da ricontrollare |
| `src/migrations/0336_verifica_canonica_storico.sql` | regole di scrittura per origine, richiedente/motivo/approvazione nello storico, copia dei task chiusi e di quelli nati dopo la 0335 |
| `src/verifica-schema.ts`, `src/verifica-boundary.ts` | tabelle Drizzle (`pgSchema("verifica")`); login crea-task e confine per Postgres embedded e test (stessi GRANT di `irrigidisci.sql`) |
| `verifica/irrigidisci.sql` | da superuser, una volta: proprietario senza login, login `paperclip_crea_task`, permessi, guardia sui trigger, `verifica.stato_confine()` |
| `verifica/password-crea-task.sh` | da root sulla macchina di crea-task: mette la password del login, chiesta a terminale o da stdin, mai negli argomenti |
| `verifica/controlla-confine.sh` | passo obbligatorio del rilascio: esce 0 solo se `verifica.stato_confine()` è tutto vero |
| `verifica/prova-confine.sh` | prova con login veri: app rifiutata, crea-task accettato, storico intero oltre i 200 caratteri |
| `verifica/ritira.sql` | da superuser: toglie guardia e trigger su `issues`, i dati restano |

### Tabelle

- `verifica.issue_verifiche`: `issue_id` (chiave), `company_id`, `testo`, `versione`, `origine`
  (`creazione`, `modifica-approvata`, `migrazione-0335`, `migrazione-0336`; `crea-task` solo per righe già scritte),
  `scritta_per_agente_id`,
  `scritta_per_utente_id`, `scritta_da_db`, `scritta_il`, `aggiornata_da_db`, `aggiornata_il`, `approvazione_id`,
  e dalla 0336 `motivo`, `richiesta_da_agente_id`, `richiesta_da_utente_id` (chi ha chiesto la modifica approvata).
- `verifica.revisioni`: una riga per ogni INSERT o UPDATE di descrizione (`campo = 'descrizione'`) e Verifica
  (`campo = 'verifica'`), con `prima` e `dopo` interi, `db_session_user`, `db_current_user`, `txid`,
  `registrata_il`; dalla 0336 anche `richiedente_agente_id`, `richiedente_utente_id`, `motivo`,
  `approvazione_id`, `versione`. Solo in aggiunta: UPDATE, DELETE e TRUNCATE rifiutati.
  `attore_dichiarato` viene da `SET LOCAL paperclip.attore = '<agente o utente>'`: è un'indicazione del server,
  il chiamante la può scrivere, quindi non vale come prova d'identità. L'identità certa è `db_session_user`.
- `verifica.da_ricontrollare`: task aperti alla migrazione con descrizione cambiata dopo la creazione
  (`dettagli.modifiche`: chi e quando dall'activity_log, `modificata_da_altri`), più sezioni Verifica, Verifica
  vuota. Chi abbia cambiato la Verifica non si ricava: lo storico vecchio tiene 200 caratteri.

### Il confine

- Il trigger `issue_verifiche_scrittura` accetta INSERT e UPDATE solo se `session_user = 'paperclip_crea_task'`.
  `session_user` non cambia con `SET ROLE` né con variabili di sessione; solo un superuser può cambiarlo.
- DELETE della Verifica: rifiutato a tutti. `issue_id` e `company_id` non si cambiano.
- Dalla 0336 la regola dipende dall'origine:
  - INSERT `creazione`: solo dal trigger `issues_verifica_alla_nascita` (AFTER INSERT su `issues`, SECURITY DEFINER,
    gira come proprietario della tabella), nella **stessa transazione** dell'INSERT del task, con il testo di
    `verifica.estrai_sezione(descrizione)` della riga appena inserita. Se il task non nasce (rollback per qualsiasi
    motivo, anche dopo l'INSERT), non nascono né canonico né storico. Il task con una sezione non vuota deve essere
    inserito dalla sessione `paperclip_crea_task` (strada B, decisione del lead del 5/12): da ogni altra sessione,
    app compresa, l'INSERT è rifiutato con `42501`, così `scritta_da_db` alla nascita è sempre `paperclip_crea_task`.
    Più sezioni: si tiene la prima e il task va in `da_ricontrollare`;
  - INSERT `crea-task`: non più ammesso (era una transazione separata da quella del task: riga orfana possibile);
  - INSERT o UPDATE `modifica-approvata`: solo `paperclip_crea_task`, con `motivo` e con un'approvazione
    `verification_change` in stato `approved`, della stessa company, collegata al task (`issue_approvals`), mai
    usata prima, con `payload->>'proposta'` uguale al testo scritto. Così anche la prima Verifica di un task che
    non l'aveva passa solo da una richiesta approvata;
  - INSERT `migrazione-0336`: solo superuser o proprietario, testo uguale a `verifica.estrai_sezione(descrizione)`;
  - ogni altro UPDATE è rifiutato (`42501`).
- Dopo `irrigidisci.sql` le tabelle sono di `paperclip_verifica_owner` (senza login): l'app ha solo SELECT;
  la guardia `verifica_guardia_trigger` annulla ogni DDL che toglie, disattiva o mette in replica i trigger.
- Il confine regge solo se il ruolo dell'app non è superuser né ha CREATEROLE o BYPASSRLS.
  `SELECT * FROM verifica.stato_confine(session_user)` lo dice riga per riga.
- `stato_confine()` richiede a crea-task l'INSERT su `issues` (strada B) e controlla che ogni suo privilegio su
  `public` e `verifica`, per tabella e per colonna, stia nell'elenco dei GRANT di `irrigidisci.sql`
  (= `CREA_TASK_GRANTS`). Il dettaglio della riga «solo con i permessi dell'elenco» nomina quelli in più
  (`account:SELECT`, `issues.status:UPDATE`). Se si aggiunge un GRANT, va aggiunto anche lì.

## Contratto con il server (AGE-6934)

1. Lettura: `verifica.issue_verifiche.testo` con la connessione normale dell'app (`verificaCanonica()` in
   `server/src/services/verifica-crea-task.ts`). Se non c'è la riga, il task non ha Verifica.
2. Scrittura: solo con la connessione `paperclip_crea_task` del server (`requireCreaTaskDb()`), mai con quella
   dell'app e senza ripiego. Se manca: 503 `confine_verifica_assente`.
   - Creazione e importazione di un task con «## Verifica»: `issueService.create` e `importIssues` aprono la
     transazione sulla connessione crea-task (`transazioneCreaTask()`), con tutte le righe collegate (etichette,
     relazioni, documento del piano, accessi, watchdog, coda di risposta rapida). Il canonico lo scrive il trigger
     di nascita nella stessa transazione; il server mette `paperclip.attore` per lo storico. Chi passa a `create`
     una sua transazione per un task con Verifica deve averla aperta con `transazioneCreaTask()` (route POST,
     dot-runner), altrimenti 500 `verifica_fuori_da_crea_task` prima dell'INSERT. I task senza sezione restano
     sulla connessione dell'app.
   - Superficie di crea-task (0336, `irrigidisci.sql`, `CREA_TASK_GRANTS`): prima `REVOKE ALL ON ALL TABLES IN SCHEMA
     public` (toglie anche il vecchio GRANT per nome), poi SELECT solo su un elenco esplicito di tabelle
     (`CREA_TASK_SELECT_TABLES`; mai `account`, `verification`, `session`, `user`); INSERT solo sulle
     tabelle scritte dalla creazione; DELETE solo su `issue_labels`, `issue_relations`,
     `issue_create_idempotency_keys`; UPDATE di colonne precise (`issues.description`, `companies.issue_counter`,
     `execution_workspaces.metadata`, `dot_agent_bindings.updated_at`) e di `issue_watchdogs`, `documents`,
     `instance_settings`. Nessun DELETE di task.
   - Modifica (o prima scrittura su un task esistente): `POST /api/issues/:id/verifica/richieste`, poi la decisione
     di un agente di un vendor diverso (o di Jegor) su `.../richieste/:requestId/decisione`. La regola del vendor si
     controlla prima; poi, in **una** transazione crea-task: approvazione `pending → approved`, canonico
     (`modifica-approvata`, `approvazione_id`, `motivo`, richiedente), sezione della descrizione riallineata, storico.
     Se il canonico è cambiato dopo la richiesta: 409 `verifica_cambiata`; una seconda decisione: 409.
3. PATCH della descrizione: la sezione `## Verifica` deve restare uguale al canonico (422 `verifica_immutabile`);
   su un task senza canonico una sezione nuova è rifiutata (422 `verifica_prima_scrittura_diretta`). Il resto della
   descrizione si cambia come prima. Una descrizione manipolata nel DB non conta: valgono il canonico e le sue
   condizioni.
4. Le chiusure (`PROVA n`) contano le condizioni del canonico, non della descrizione.
5. La descrizione resta una vista compatibile: la sezione `## Verifica` c'è ancora ed è riallineata dal server a
   ogni modifica approvata. API, CLI e UI che la leggono dalla descrizione continuano a funzionare.
6. Storico: `GET /api/issues/:id/verifica/storico` → `{ issueId, revisioni: [...] }` con campo, operazione, prima,
   dopo, versione, motivo, `approvazioneId`, richiedente, `dbSessionUser`, `txid`, data. Canonico, descrizione e
   decisione della stessa modifica hanno lo stesso `txid`.
7. `paperclip.attore` lo mette il server (`set_config(..., true)`) nella transazione crea-task e in quella che crea il task.
8. Il payload della richiesta ha `attuale: null` quando il task non ha ancora un canonico (la UI scrive «prima
   scrittura»).

### Avvio del server

- DB esterno: il server legge la connessione crea-task da `PAPERCLIP_CREA_TASK_DATABASE_URL_FILE` (file con la
  stringa di connessione) o `PAPERCLIP_CREA_TASK_DATABASE_URL`. **Rifiuta l'avvio** se manca, se non entra come
  `paperclip_crea_task`, se l'app usa le stesse credenziali, se `verifica.stato_confine(session_user)` non c'è o ha
  una riga falsa. Niente ripiego sulle credenziali dell'app.
- Postgres embedded (sviluppo): il server crea il login crea-task con una password casuale del processo. Lì l'app
  è superuser del suo cluster, quindi il confine vero c'è solo con il DB esterno.
- Il file della credenziale deve essere leggibile solo dal processo del server (per esempio `LoadCredential=` di
  systemd), non dall'utente con cui girano gli agenti: vedi sotto.

### Limiti noti

- Un task cancellato e reinserito con lo stesso `id` non nasce se aveva già un canonico (chiave duplicata): il
  canonico non si cancella.
- `paperclip_crea_task` può aggiornare `issues.description` e `updated_at` (e le colonne della decisione in
  `approvals`): serve a riallineare la vista nella stessa transazione. Ogni UPDATE della descrizione finisce
  comunque in `verifica.revisioni` con `db_session_user`.

## La credenziale di crea-task

Gli agenti girano come utente `agenzia` e leggono tutto quello che legge lui, `config.json` di Paperclip
compreso. La password di `paperclip_crea_task` quindi non va in nessun file leggibile da `agenzia`: sta solo
nel servizio crea-task, su un'altra macchina o in un container con il segreto di root, e gli agenti lo chiamano
con il loro token.

`irrigidisci.sql` crea il login senza password: finché non c'è, nessuno entra come `paperclip_crea_task`.
La password la mette `password-crea-task.sh`, lanciato da root sulla macchina di crea-task:

```
PGHOST=<db> PGPORT=<porta> PGUSER=<superuser> PGDATABASE=<db> ./password-crea-task.sh
```

La connessione da superuser viene da `~/.pgpass` di root (o `PGSERVICE`), non da URL o `PGPASSWORD`: lo script
rifiuta argomenti, `PGPASSWORD` e `DATABASE_URL`. La password si scrive alla richiesta senza vederla (o arriva
da stdin, per esempio da un file di root: `./password-crea-task.sh < /run/secrets/crea-task`); `\password` di
psql la trasforma in hash SCRAM prima di mandarla, così nel DB e nei log del server non c'è il testo in chiaro.
Non usare mai `ALTER ROLE … PASSWORD '…'` né `psql -v …=<segreto>`: finiscono negli argomenti dei processi,
nella cronologia della shell e con `log_statement` nei log.

## Messa in produzione (Merge & Deploy, IT)

1. Copia del DB, poi la migrazione col rilascio. È SQL puro: sulla linea 2026.1023 (produzione) è la 0335,
   sulla linea 2026.1117 la stessa migrazione è la 0452. Provate tutte e due sulla copia del DB.
   La 0336 va dopo; se `irrigidisci.sql` è già stato lanciato va applicata da superuser
   (`DATABASE_MIGRATION_URL`), perché le tabelle sono di `paperclip_verifica_owner`.
2. Da superuser: `irrigidisci.sql -v app_role=<ruolo dell'app>` (di nuovo dopo la 0336: aggiunge i permessi di
   colonna di crea-task e i controlli nuovi di `stato_confine`). Se il ruolo dell'app è superuser serve prima
   un altro superuser per l'amministrazione, poi `-v declassa_app=1`.
3. Sulla macchina di crea-task, da root: `password-crea-task.sh`; poi il file della connessione per il server
   (`PAPERCLIP_CREA_TASK_DATABASE_URL_FILE`), leggibile solo dal suo processo.
4. **Passo obbligatorio**: `controlla-confine.sh` con la connessione dell'app. Se non esce 0 il rilascio si
   ferma: la sola migrazione lascia l'app proprietaria delle tabelle e il confine aperto. Il risultato (le righe
   stampate) va nel task del rilascio. Il server stesso rifiuta l'avvio se il confine non è completo.
5. Ritiro: `ritira.sql` e il codice di prima; nessun dato perso.
