# AGE-7072 · Admission: non adottare il run queued del vecchio assegnatario

## Specify

Caso AGE-7071 / AGE-6889. Un issue passa dall'agente A all'agente B mentre un run di A è
`queued` e `issues.executionRunId` è null (il lock si scrive solo al claim). L'admission della wake
di B (`services/heartbeat/queue.ts`, ricerca legacy) trova il run di A, lo adotta come holder,
lo scrive in `executionRunId` e differisce la wake di B: la wake si fonde in una wake
`deferred_issue_execution` esistente (anche orfana) e non nasce nessun run di B. Il run di A viene
poi cancellato al claim (`issue_assignee_changed`) senza che nessuno svegli B: il task resta fermo.

Requisiti:

1. R1 — Prima di adottare un run legacy non `running`, l'admission decide se il suo agente possiede
   ancora l'issue con la stessa regola della staleness dei run queued (`decideIssueOwnership` con i
   bypass di workspace-busy retry, wake di interazione, partecipante di review corrente e recovery
   source-scoped autorizzata).
2. R2 — Se il run è di un ex-assegnatario senza bypass: si cancella con errorCode
   `lock_released_on_reassignment` (e la sua wake request), non si scrive in `executionRunId`, e la
   wake di B prosegue creando il proprio run.
3. R3 — Un run legittimo (es. partecipante di review su issue `in_review`) resta attivo e viene
   adottato come oggi.
4. R4 — Gara queued→running: la cancellazione è vincolata allo stato letto (`queued`); se zero righe,
   il run (ora `running`) viene adottato come holder e la wake si differisce come oggi.
5. R5 — Un run `running` non viene mai cancellato dall'admission.

## Clarify

- Perché non il confronto semplice di agentId: un revisore, una wake di interazione o una recovery
  autorizzata girano legittimamente su un issue assegnato ad altri; cancellarli romperebbe review e
  recovery.
- `scheduled_retry` resta gestito da `cancelStaleScheduledRetry` (invariato).
- Il blocco sull'holder in `executionRunId` (confronto di agentId) resta invariato: fuori perimetro
  della correzione 1.
- Correzioni 2 e 3 dell'AGE-7071 (rete per wake orfane, promozione post-cancel) sono task separati.

## Verifica

- Regressione: run queued di A, `executionRunId` null, issue assegnato a B con una wake deferred
  orfana di B → la wake di B crea esattamente un run queued di B, il run di A è
  `cancelled`/`lock_released_on_reassignment`, `coalescedCount` della wake orfana invariato.
- Negativo: run queued del partecipante di review su issue `in_review` assegnato a un altro agente →
  dopo la wake dell'assegnatario il run del revisore non è cancellato.
