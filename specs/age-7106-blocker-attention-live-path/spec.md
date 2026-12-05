# AGE-7106 · blockerAttention «covered» solo con percorso di esecuzione vivo

## Specify

`listIssueBlockerAttentionMap` (`server/src/services/issues.ts`) mette una catena di blocchi in
`covered` anche quando sull'anello finale non gira nulla: basta lo stato (`in_review`,
`in_progress`), un assegnatario persona, un'interazione o approvazione pendente, un recupero aperto,
oppure una wake `deferred_issue_execution` orfana. Censimento AGE-7079: 319 catene «covered», solo
12 con un run vivo sull'anello finale. Le catene finte-coperte spariscono dalla coda di attenzione
(`attention.ts` salta `covered` e `blockingTreeLive`) e restano ferme senza che nessuno se ne accorga.

Requisiti:

1. R1 — Un anello è percorso vivo solo se ha:
   a) il run di esecuzione corrente (`executionRunId`) in `queued` o `running`, della stessa company,
      riferito allo stesso task e, se il task ha un agente assegnatario, di quell'agente;
   b) una wake `queued` non ancora presa (`runId` nullo) della stessa company e dello stesso task
      e, se il task ha un agente assegnatario, di quell'agente;
   c) una wake `deferred_issue_execution` viva secondo il criterio condiviso di AGE-7073
      (`isDeferredWakeLiveExecutionPath`: holder `queued`/`running`/`scheduled_retry` valido sullo
      stesso task), con lo stesso vincolo di assegnatario. Qui non vale la tolleranza di
      freschezza (10 minuti) del criterio condiviso: una differita senza holder, anche recente,
      è orfana e da sola non copre (verifica di AGE-7106).
   Il run deve nominare il task (`contextSnapshot.issueId` uguale); un run senza issueId non conta.
   Il percorso vivo conta solo sull'anello finale: un run su un anello intermedio non copre un
   anello finale fermo più a valle.
2. R2 — Stato (`todo`, `in_review`, `in_progress`), assegnatario persona, interazione o approvazione
   pendente e recupero aperto, senza percorso vivo, non marcano più `covered`.
3. R3 — Le attese esplicite (assegnatario persona, interazione o approvazione pendente, recupero
   aperto sano) restano distinte dai blocchi da sistemare: nuova categoria diagnostica
   `state: "stalled"`, `reason: "explicit_wait"`, contata in `waitingBlockerCount`.
   Precedenza alla radice: `needs_attention` > `stalled_review` > `explicit_wait` > `covered`.
4. R4 — `in_review` senza percorso vivo e senza attesa esplicita resta `stalled_review`.
5. R5 — `done` realmente risolto (senza finalize in sospeso) resta risolto come oggi.
6. R6 — `blockingTreeLive` è vero solo se un anello finale aperto dell'albero ha un percorso vivo (R1);
   `in_progress`, persona e attese esplicite non bastano.

## Clarify

- Wake differita «recente senza holder»: non copre, a qualunque età. In blockerAttention conta solo
  l'holder vivo (R1c); la finestra di freschezza di AGE-7073 resta valida per grafo, recupero e
  watchdog, non per marcare una catena `covered`.
- Run in esecuzione di un ex assegnatario: non copre (il task non è più suo).
- Attesa esplicita a monte di una catena: l'anello che ha l'attesa è l'anello finale di quel ramo,
  come oggi.
