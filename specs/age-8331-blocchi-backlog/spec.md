# AGE-8331 · Un task in backlog non può bloccare

## Specify
Paperclip non risveglia mai i task `backlog`. Una relazione `blocks` con blocker in backlog ferma per
sempre la catena (censimento AGE-8325: 299 catene, 146 foglie). Gli agenti usano task in backlog come
sveglia («Promemoria …») o come attesa («Per Jegor …»).

Requisiti:
1. R1 — `syncBlockedByIssueIds` (creazione, modifica, e ogni percorso che lo usa) sotto lock rifiuta con
   422 `blocker_in_backlog` ogni blocker NUOVO in `backlog`. Il messaggio indica le alternative:
   monitor sul task attivo, interazione formale, blocker in todo con assegnatario.
2. R2 — I blocker in backlog già presenti restano finché non gira la migrazione (nessuna modifica
   retroattiva); cambiare altri blocker dello stesso task non fallisce.
3. R3 — Import da portabilità: un blocker importato in backlog viene saltato con avviso (stessa regola).
4. R4 — Comando `pnpm blockers:migrate-backlog`: anteprima di default, `--apply` scrive. Per ogni task
   aperto bloccato da backlog: rimuove la relazione; se il task è di un agente ed è (o diventa, se
   `blocked` senza altri blocker aperti) `in_progress`/`in_review`, programma un monitor all'ora del
   promemoria (monitor del blocker, data/ora nel titolo in Europe/Rome, altrimenti ora+2 minuti).
   Con più promemoria: se almeno uno è già scaduto o senza data, il monitor scatta a ora+2 minuti;
   altrimenti vale il primo futuro (QA AGE-8331, caso 1).
   Un task `blocked` senza agente assegnato i cui unici blocker aperti sono promemoria backlog NON si
   tocca: resterebbe bloccato senza sveglia. Compare in `skipped` nell'anteprima e nell'esecuzione
   (QA AGE-8331, caso 2).
   Commento di sistema + riga activity `issue.backlog_blocker_migrated` con motivazione.
5. R5 — Richieste a Jegor (blocker assegnato a utente, titolo «Per Jegor»/«Da approvare») solo elencate:
   le gestisce AGE-8326. I task blocker non si toccano.
5b. R5b — Si convertono solo i promemoria riconoscibili (titolo che inizia con «[Promemoria]»/«[Reminder]», oppure con «Promemoria»/«Reminder» seguito subito da una data AAAA-MM-GG; la sola parola nel titolo non basta, es. «Implementare promemoria automatici per email» resta `unclassified`). Ogni altro
   blocker in backlog può essere un prerequisito vero: relazione, stato, monitor e audit restano
   invariati, anche a ogni `--apply`; compare nell'elenco `unclassified` di anteprima e report
   (QA AGE-8331, secondo e terzo KO).
6. R6 — Idempotente: la seconda esecuzione non cambia relazioni, monitor, commenti o audit.

## Clarify
- Spostare un task bloccante in backlog dopo (cambio stato del blocker) non è coperto qui: va deciso
  dal lead (rifiuto o avviso), segnalato nella PR.
- Nessun SQL manuale: il comando usa i servizi applicativi (`issueService.update`, `prepareIssueMonitorUpdate`).
