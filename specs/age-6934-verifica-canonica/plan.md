# Piano · AGE-6934

## DB (`packages/db`)

- `src/migrations/0336_verifica_canonica_storico.sql` (idempotente):
  - `issue_verifiche`: `motivo`, `richiesta_da_agente_id`, `richiesta_da_utente_id`; origine ammette `migrazione-0336`.
  - `revisioni`: `richiedente_agente_id`, `richiedente_utente_id`, `motivo`, `approvazione_id`, `versione`.
  - `proteggi_verifica()` riscritta: crea-task per INSERT `crea-task`; INSERT/UPDATE `modifica-approvata` solo con
    approvazione valida (tipo, stato, collegamento al task, proposta = testo, ID nuovo); INSERT `migrazione-0336`
    solo da superuser o proprietario della tabella, task chiuso, testo = sezione estratta, riga assente.
  - `storico_verifica()` copia richiedente, motivo, approvazione, versione nella revisione.
  - Copia dei task chiusi, punto di partenza della descrizione dei chiusi, anomalie.
  - GRANT a crea-task (se il ruolo esiste): UPDATE colonne di `approvals` e `issues`.
- `src/verifica-schema.ts`: tabelle Drizzle dello schema `verifica`, fuori da `schema/` (drizzle-kit non le genera:
  la migrazione è SQL a mano). Esportate da `index.ts`.
- `verifica/irrigidisci.sql`, `stato_confine()`: i GRANT nuovi; `LEGGIMI.md`: contratto aggiornato.

## Server

- `services/verifica-crea-task.ts`: connessione crea-task (registro di processo), configurazione da
  `PAPERCLIP_CREA_TASK_DATABASE_URL_FILE` / `PAPERCLIP_CREA_TASK_DATABASE_URL`, controllo all'avvio
  (`session_user`, `stato_confine`), provisioning automatico solo per Postgres embedded (dev e test), lettura
  canonico e storico, `insertOnCreate`, `applyApproved` (una transazione).
- `services/issue-verification.ts`: via la Map; `assertVerificaOnUpdate` confronta col canonico e vieta la prima
  scrittura diretta; `requestChange` ammette task senza canonico; `decide` approva con `applyApproved`.
- `services/issues.ts`: create scrive il canonico nella transazione; update passa il canonico al controllo.
- `routes/issues.ts`: prova di chiusura dal canonico. `routes/issue-verification.ts`: `GET .../verifica/storico`.
- `index.ts`: configura la connessione crea-task all'avvio, rifiuto con DB esterno senza confine.

## Test

- `packages/db/src/verifica-canonica-migration.test.ts`: task aperti e chiusi, confronto testo canonico/descrizione
  prima e dopo la 0336 rilanciata; ruolo app non superuser: 42501 su INSERT/UPDATE; crea-task: INSERT ok, UPDATE
  senza approvazione rifiutato, con approvazione ok; storico con tutti i campi.
- `server/src/__tests__/issue-verifica-canonica-routes.test.ts`: API con Postgres embedded e connessione crea-task
  vera: 4xx su prima scrittura e modifica diretta (descrizione), 201 creazione valida, modifica approvata da vendor
  diverso applicata, storico letto da API.
- `issue-verification.test.ts` aggiornato (niente Map).

## Compatibilità

- Client che leggono la descrizione: invariati (la sezione resta, riallineata dal servizio).
- `withApprovedVerificaChange` rimossa: nessun uso fuori dal modulo.
- Prima scrittura via PATCH: ora 422 con istruzioni per la richiesta.
- Rilascio: prima AGE-6935 (ruolo, file URL, `irrigidisci.sql` aggiornato), poi la 0336 con URL di migrazione del
  proprietario se `irrigidisci.sql` è già stato lanciato.

## Revisione dopo KO QA (5/12)

- KO 1: la prima scrittura usava una seconda transazione (crea-task) confermata prima di quella del task; un errore
  tardivo lasciava una riga orfana. Due connessioni non si rendono atomiche senza 2PC, e molti chiamanti passano
  già una transazione dell'app (route, tool del runner, chat, dot-runner). Scelta: trigger `AFTER INSERT` su
  `issues` (SECURITY DEFINER, del proprietario di `verifica`) che scrive il canonico con origine `creazione`;
  `proteggi_verifica` accetta `creazione` solo da proprietario/superuser dentro un trigger (`pg_trigger_depth() >= 2`)
  e non accetta più l'INSERT `crea-task`. Il server toglie `scriviVerificaAllaCreazione` e mette solo
  `paperclip.attore`.
- KO 2: l'importazione inserisce direttamente in `issues`: con il trigger il canonico nasce anche lì, senza codice
  a parte.
- Guardia dei trigger a 8, `stato_confine` controlla il trigger di nascita, `ritira.sql` lo toglie.

