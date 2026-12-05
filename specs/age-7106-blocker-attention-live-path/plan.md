# Piano

1. `packages/shared/src/types/issue.ts`: `IssueBlockerAttentionReason` += `"explicit_wait"`,
   `IssueBlockerAttention.waitingBlockerCount?: number`.
2. `server/src/services/issues.ts` `listIssueBlockerAttentionMap`:
   - run: la query dei run correnti legge `agentId` e `contextSnapshot.issueId`; vale solo se il run
     è di quel task e, con agente assegnatario, di quell'agente;
   - run holder: run `queued`/`running`/`scheduled_retry` con `contextSnapshot.issueId` nel grafo;
   - wake: la query legge `agentId`, `status`, `createdAt`; `queued` vale con lo stesso agente,
     `deferred_issue_execution` passa da `isDeferredWakeLiveExecutionPath`
     con `createdAt` nullo, cioè vale solo con holder vivo (niente finestra di freschezza);
   - `classifyPath`: percorso vivo → covered; attesa esplicita/persona → `waiting`; `in_review` →
     stalled; il resto come oggi; nei rami intermedi la precedenza è attention > stalled > waiting;
   - radice: `waitingBlockerCount`, stato `stalled` con `reason: "explicit_wait"`;
   - `pathHasLiveWork`: solo percorso vivo (R1).
3. `ui/src/components/StatusIcon.tsx`: etichetta per `explicit_wait`.
4. TDD: test in `issue-blocker-attention.test.ts` prima rossi, poi codice; aggiornati i test che
   fissavano il vecchio comportamento (persona e recupero aperto «covered»).
