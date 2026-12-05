# AGE-6934 · Verifica canonica nel servizio e storico transazionale

Decisione del Lead Prodotti su AGE-6920 (05/12): `verifica.issue_verifiche` (migrazione 0335) è l'archivio
canonico della Verifica. La sezione «## Verifica» della descrizione resta una vista compatibile.

## Requisiti

1. **Lettura canonica.** Stato della verifica, prova di chiusura (`PROVA n`), controllo «done senza verifica» e
   base delle richieste di modifica leggono `verifica.issue_verifiche`, non la descrizione.
2. **Modifica solo dal servizio crea-task.** Il server cambia il canonico solo con una connessione dedicata,
   sessione Postgres `paperclip_crea_task`, credenziali diverse da quelle dell'app. Niente ripiego sulla
   connessione dell'app: senza connessione crea-task la scrittura fallisce (503) e, con DB esterno, il server
   non parte.
3. **Creazione (rivista dopo il KO QA del 5/12).** Ogni task inserito con una sezione `## Verifica` nasce con la
   riga canonica (`origine = creazione`, autore agente o utente del task) scritta dal trigger DB
   `issues_verifica_alla_nascita` nella **stessa transazione** dell'INSERT: task, canonico e storico sono atomici.
   Se il task fallisce anche dopo l'INSERT (es. etichetta inesistente), non resta niente. Vale per ogni chiamante,
   compresa l'importazione di un'azienda (task aperti e chiusi). Il testo viene dalla riga del task, non da un
   valore del server.
   **Strada B (decisione del Lead Prodotti, 5/12, dopo il secondo KO QA):** l'INSERT di un task con sezione
   `## Verifica` lo fa la connessione `paperclip_crea_task`, in un'unica transazione con canonico, storico e righe
   collegate; `scritta_da_db` e `db_session_user` alla nascita sono `paperclip_crea_task`. Dalla sessione dell'app
   lo stesso INSERT riceve 42501. I task senza sezione restano sulla connessione dell'app.
4. **Nessuna scrittura diretta.** Un PATCH della descrizione che aggiunge (prima scrittura), cambia o toglie la
   sezione rispetto al canonico riceve 422 `verifica_immutabile` / `verifica_prima_scrittura_diretta`.
   Vale per agenti e board.
5. **Modifica approvata.** Prima scrittura su un task senza canonico e modifica passano dalla richiesta
   `verification_change` approvata da un agente di vendor diverso (o dalla board). La regola del vendor si
   controlla prima della transazione. Nella stessa transazione, sulla connessione crea-task: richiesta da
   `pending` ad `approved`, scrittura canonica (`origine = modifica-approvata`, `approvazione_id`, `motivo`,
   richiedente), descrizione riallineata, storico. Si elimina la Map in memoria `withApprovedVerificaChange`.
6. **Il DB controlla l'approvazione.** Il trigger accetta un UPDATE (o un INSERT `modifica-approvata`) solo se
   `approvazione_id` è nuova, la richiesta è `verification_change`, `approved`, collegata al task e la sua
   proposta è il testo scritto.
7. **Storico append-only.** `verifica.revisioni` registra per ogni scrittura: task, richiedente (agente o
   utente), identità DB (`db_session_user`), data, motivo, testo prima e dopo, ID approvazione, versione.
   Lettura con `GET /api/issues/:id/verifica/storico`.
8. **Migrazione 0336.** Aggiunge le colonne, copia la Verifica dei task chiusi (`done`, `cancelled`) che la 0335
   aveva lasciato fuori (`origine = migrazione-0336`), registra la descrizione dei task chiusi come punto di
   partenza dello storico, segnala anomalie in `da_ricontrollare`. Nessuna cancellazione, nessuna riscrittura
   del testo originale. Idempotente.
9. **Permessi.** Ruolo app: SELECT sul canonico, INSERT/UPDATE rifiutati (42501). Crea-task: in più UPDATE di
   colonne precise su `approvals` e `issues` (vedi plan).

## Fuori ambito

- Provisioning del ruolo in prova e produzione: AGE-6935 (IT).
- Rimozione della sezione dalla descrizione: resta finché esistono client che la leggono.

## Chiarimenti (clarify)

- *Prima scrittura su task vecchi*: prima era ammessa una volta via PATCH; ora passa dalla richiesta approvata
  (decisione del lead: «nessuna prima scrittura diretta da agente o board»).
- *Board*: può approvare (è vendor diverso per definizione), non può scrivere direttamente.
- *Sezione presente ma non canonica* (creazione con sezione non valida da board o sistema): resta testo libero
  congelato; la verifica vera si scrive con richiesta approvata.
