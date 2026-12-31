# AGE-8349 · Policy delle richieste a Jegor, scadenza ed esito per tutti gli iscritti

Padre: AGE-8326 (decisione tecnica, punti 2 e 4). Base: AGE-8348 (richiesta condivisa per perimetro esatto, PR #98).

## Specify

1. `POST /api/issues/:id/human-requests` accetta solo richieste di materia riservata **R1–R8**
   (`decisionKind` = `R1`…`R8`, `decisioni.md`). Tutto il resto è rifiutato con 422, senza creare
   interazione, card Slack, task o iscrizione.
2. Quattro tipi sono vietati anche quando la materia dichiarata è R1–R8. Il rifiuto cita la regola
   e indica il destinatario corretto:
   | tipo | riconosciuto da | destinatario | regola |
   |---|---|---|---|
   | `command` (comandi, permessi tecnici) | `decisionKind` `command`/`comando`/`permesso_tecnico`, oppure blocco di codice / `ssh`, `sudo`, «esegui/lancia/incolla il comando», «terminale» | IT | richieste-jegor.md (comandi da incollare, coda `chiedi-a-jegor`), decisioni.md |
   | `secret` | `decisionKind` `secret`, oppure secret/token/API key/password/credenziali/rotazione | Sicurezza | richieste-jegor.md («Secret, token… non li chiedi a Jegor») |
   | `manual_connection` | `decisionKind` `manual_connection`/`collegamento`, oppure collegare/connettere/login/OAuth a mano | IT | regole comuni (login dei motori fa l'IT, bottone «Collega») |
   | `test` | `decisionKind` `test`/`collaudo`, oppure «testa/prova/collauda/verifica che funzioni» | CTO | regole di sviluppo (i test non si chiedono a Jegor: il blocco va al lead), decisioni.md |
   Corpo d'errore: `{ error, details: { code: "human_request_not_for_jegor", category, destination, rule } }`.
3. Ogni richiesta ha una **scadenza applicativa** `expiresAt` (input `expiresAt` ISO oppure
   `expiresInHours`; predefinita 72 h, minimo 1 h, massimo 14 giorni). Un iscritto successivo non la cambia.
4. Ogni iscrizione può indicare `dependentIssueId`: il sotto-task (figlio diretto del task iscritto)
   che contiene la parte di lavoro che dipende dall'autorizzazione.
5. **Esito unico e atomico** per tutti gli iscritti, in una sola transazione con la risoluzione
   dell'interazione:
   - **sì** (`accepted`): esito registrato su richiesta e iscritti; tutti gli agenti iscritti vengono svegliati.
   - **no** (`rejected`), **scadenza** (`expired`), ritiro/annullo (`cancelled`): esito registrato;
     i `dependentIssueId` ancora aperti passano a `cancelled`; gli agenti vengono svegliati per il resto.
   - Una seconda risoluzione non registra un secondo esito (`status = 'pending'` come guardia).
   - **Nessuna scadenza diventa assenso**: alla scadenza l'interazione passa a `expired`; un sì
     arrivato dopo `expiresAt` è rifiutato con 409 e non registra nulla.
   - Audit: `activity_log` `issue.human_request_resolved` sul task d'origine e
     `issue.human_request_outcome` su ogni task iscritto; nessun task assegnato a Jegor.
6. Le sveglie partono dopo il commit, da un passaggio periodico (scheduler heartbeat) che prende
   gli iscritti con esito e senza `woken_at`, con claim atomico; lo stesso passaggio fa scadere le
   richieste oltre `expiresAt` e riallinea quelle la cui interazione è stata chiusa da altri percorsi.

## Clarify

- R9 esiste in `decisioni.md` (proposta AGE-8771, «vale nel frattempo") ma il task dice R1–R8: si
  implementa R1–R8 come da Verifica; l'insieme è una costante (`JEGOR_RESERVED_MATTERS`) da
  allargare con decisione del lead.
- La classificazione per contenuto è conservativa (parole forti); la materia dichiarata resta il criterio primario.

## Plan

- `server/src/services/human-request-policy.ts`: `classifyHumanRequest()` pura → `{ ok } | { ok:false, category, destination, rule, message }`.
- Migrazione `0422`: `shared_human_requests.expires_at` (not null, default `now()+72h` per le righe esistenti),
  `resolved_at`; `shared_human_request_subscribers.dependent_issue_id`, `outcome`, `outcome_recorded_at`, `woken_at`.
- `server/src/services/shared-human-request-outcomes.ts`: `recordSharedHumanRequestOutcomeInTx(tx, interaction, now)`
  chiamato da accept/reject del servizio interazioni (stessa transazione) e dalla scadenza.
- `issueThreadInteractionService.expirePendingInteraction(id, reason, afterExpireInTransaction)`.
- `sharedHumanRequestService.sweep(now, { wake })`: scadenze, riallineamento, sveglie.
- Route: policy prima di qualsiasi scrittura; schema con `expiresAt`/`expiresInHours`/`dependentIssueId`.
- `index.ts`: sweep nel giro periodico dopo `sweepStaleIssueLocks`.

## Tasks

1. Test (rossi): policy pura; API 4 tipi vietati + materia non riservata → 422, nessuna riga creata;
   due iscritti × sì / no / scadenza → un solo esito, audit, dipendenti annullati, due sveglie, una sola volta.
2. Migrazione + schema. 3. Policy + route. 4. Esito in transazione + scadenza + sweep. 5. Hook nello scheduler.

## Analyze

- Concorrenza sì vs scadenza: entrambe passano da `issue_thread_interactions.status = 'pending'` con
  `FOR UPDATE`; vince una sola, l'altra riceve 409 / nessun effetto.
- Il sì in ritardo: controllo `expires_at <= now` dentro la transazione di accept → 409, rollback.
- Le sveglie fuori transazione: se la sveglia fallisce, `woken_at` torna `NULL` e il giro successivo riprova.
