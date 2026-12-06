# AGE-6372 · Coda del board separata dalle modifiche della Verifica

## Specify

La coda live `GET /api/companies/:companyId/approvals?status=pending` del board restituisce 32
richieste `verification_change` con `approvatoreIndicato` (un agente di altro vendor) più una vecchia
approvazione board. Le richieste indirizzate a un agente non chiedono una decisione al board e i
pulsanti generici Approve/Reject non sono validi per questo tipo (la decisione passa da
`POST /api/issues/:id/verifica/richieste/:requestId/decisione` con motivazione).

Requisiti:

1. R1 — La lista approvals letta da un attore board esclude le `verification_change` aperte
   (`pending`, `revision_requested`) con `approvatoreIndicato` valorizzato.
2. R2 — I conteggi del board (Dashboard `pendingApprovals`, badge della sidebar, voci approvals
   della coda attention/Inbox, approvazione pendente associata a un task in revisione) escludono
   le stesse richieste.
3. R3 — L'approvatore indicato (agente) continua a vedere la propria richiesta: la lista per gli
   agenti non cambia, `GET /approvals/:id` e `GET /issues/:id/verifica` restano invariati.
4. R4 — Una `verification_change` indirizzata al board (`approvatoreIndicato` nullo) resta in coda
   e la UI la mostra con identificativo e link del task, Verifica attuale, proposta, differenza
   riga per riga e motivo.
5. R5 — Per le `verification_change` la UI non mostra Approve/Reject generici (che chiamano
   `/approvals/:id/approve|reject`): mostra un modulo con motivazione obbligatoria che chiama
   l'endpoint dedicato della decisione.
6. R6 — Difesa in profondità: la UI scarta comunque dalla coda board le richieste indirizzate a un
   agente, anche se un server vecchio le restituisce.

## Clarify

- «Destinazione esplicita» al board: oggi il payload ha solo `approvatoreIndicato` (oggetto o `null`);
  null = board. Nessun altro campo da introdurre.
- Le richieste già decise (approvata/respinta) restano visibili nella vista «All» del board: lo storico
  non chiede azioni. Si filtrano solo quelle aperte.
- Motivazione minima: il server chiede almeno 30 caratteri; la UI applica lo stesso limite prima
  dell'invio, il server resta l'autorità.
