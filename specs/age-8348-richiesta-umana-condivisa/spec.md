# AGE-8348 · Richiesta umana condivisa con chiave di perimetro esatto

Padre: AGE-8326 (decisione tecnica, punti 2 e 3 del contratto). Scadenza, esito a tutti gli iscritti e
policy R1–R8 sono di AGE-8349; la migrazione storica è di AGE-8350.

## Specify
- Un agente apre una richiesta umana formale sul proprio task con `POST /api/issues/:id/human-requests`:
  destinatario umano (`addresseeUserId`), tipo di decisione (`decisionKind`), azione (`action`), risorse
  canoniche (`resources`, elenco esatto: file, righe, oggetti) e perimetro esatto (`scope`, oggetto JSON).
- Chiave condivisa = azienda + destinatario + tipo + azione + digest SHA-256 del perimetro canonico
  (risorse ripulite, deduplicate e ordinate; `scope` con chiavi ordinate).
- Se esiste già una richiesta pendente con la stessa chiave, il task si iscrive a quella: nessuna nuova
  interazione, nessuna nuova card Slack. Altrimenti nasce un'interazione `request_confirmation` sul task
  con `resolverPolicy: human_only`, `continuationPolicy: wake_assignee`, destinatario umano: la card Slack
  la pubblica il ponte esistente (`enqueueIssueInteractionChatPublications`).
- Due richieste concorrenti con la stessa chiave producono una sola richiesta pendente, una sola
  interazione, una sola pubblicazione, entrambi i task iscritti.
- Perimetri diversi (anche parzialmente sovrapposti) = richieste e interazioni distinte; l'esito di una
  non tocca l'altra.
- Il revisore delle azioni governate non viene scavalcato: la richiesta non porta `toolAction`
  (resta server-owned e rifiutata dalla validazione) e non si estende a richieste con altra chiave.

## Clarify
- Una richiesta resta «pendente» finché la sua interazione è `pending`; se l'interazione è chiusa
  (accettata, rifiutata, scaduta, ritirata) la richiesta si allinea allo stato e una nuova domanda sullo
  stesso perimetro apre una nuova richiesta (la propagazione dell'esito agli iscritti è AGE-8349).
- Solo agenti o board possono aprirla; l'agente deve poter scrivere sul task (stessi controlli della
  rotta delle interazioni).

## Plan
- DB: tabelle `shared_human_requests` (indice unico parziale sulla chiave dove `status = 'pending'`) e
  `shared_human_request_subscribers` (unico per richiesta+task). Migrazione 0421 additiva.
- Servizio `server/src/services/shared-human-requests.ts`: `canonicalHumanRequestScope`,
  `requestOrSubscribe` in transazione con `pg_advisory_xact_lock` sulla chiave; l'interazione nasce
  prima di scrivere righe con FK sul task (evita attese sul lock FOR UPDATE del task); l'indice unico
  è la rete di sicurezza.
- Rotta in `routes/issues.ts`.
- Test API su Postgres embedded: `server/src/__tests__/shared-human-requests-routes.test.ts`.

## Tasks
1. Test rossi: concorrenza stesso perimetro; sovrapposizione parziale + sì su uno solo; digest canonico.
2. Schema, migrazione, servizio, rotta: test verdi.
3. Regressione sui test delle interazioni + typecheck.

## Analyze
- Concorrenza: il lock consultivo serializza le richieste con la stessa chiave; la seconda vede la riga
  pendente e si iscrive. Indice unico parziale come garanzia finale.
- Interazione orfana: se insert o commit della riga falliscono dopo la creazione dell'interazione,
  l'interazione viene ritirata (withdraw best-effort) prima di propagare l'errore.
- Idempotency (revisione QA): la chiave dell'interazione è unica per singola richiesta
  (`shared-human-request:<digest>:<uuid>`), mai solo per perimetro. Una chiave deterministica
  farebbe ripubblicare allo stesso task una card già accettata (sì vecchio esteso a richiesta
  nuova) o darebbe 409 permanente con un testo diverso. Test: stesso task dopo chiusura →
  nuova card pendente; testo diverso → nuova richiesta.
- Nessun task assegnato a Jegor viene creato.
