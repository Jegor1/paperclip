# AGE-7228 · La wake dell'approvatore della Verifica non deve perdersi

## Specify

Caso reale (AGE-2580, 4/12/2026). L'assegnatario apre una richiesta `verification_change` e indica un approvatore
agente di un altro vendor. La rotta `POST /issues/:id/verifica/richieste` sveglia l'approvatore con
`wakeReason=verification_change_requested`. La wake resta in attesa dietro il lock di esecuzione del task. Quando
viene promossa, il run dell'approvatore viene cancellato con `issue_assignee_changed` da `decideQueuedRunStaleness`,
perché l'approvatore non è l'assegnatario.

L'approvazione resta `pending`. La recovery del run legacy riuscito (`reconcileLegacyContinuation`) vede
l'approvazione pendente come percorso durevole (`durablePathReason="approval"`) e non fa nulla. Il task resta
`in_progress` senza run vivi, senza wake e senza azioni di recovery.

### Requisiti

- R1. Il dispatch ammette un run `verification_change_requested` di un agente diverso dall'assegnatario solo se,
  al momento del dispatch, quell'agente è l'approvatore indicato (`payload.approvatoreIndicato.agentId`) di
  un'approvazione `verification_change` **pending** collegata allo stesso task e alla stessa company.
- R2. Senza questa prova (agente diverso, approvazione già decisa, altro task, altra company) la regola attuale
  resta invariata: il run viene cancellato con `issue_assignee_changed`.
- R3. La recovery riprende una richiesta pendente il cui approvatore agente non ha wake in coda né run vivi sul
  task: accoda una nuova wake `verification_change_requested` per l'approvatore.
- R4. Ripresa limitata e idempotente: il conteggio è fatto sui run durevoli dell'approvatore su quel task con
  quel wakeReason, creati dopo la richiesta. Al massimo 3 wake per richiesta, compresa quella originale, e almeno
  15 minuti dall'ultimo tentativo (dalla richiesta se non ci sono tentativi). La chiave di idempotenza
  `verification_change_approver:<approvalId>:<n>` prenota il tentativo: un indice univoco parziale
  (`agent_wakeup_requests_verification_approver_rewake_uq`, migrazione 0336) rifiuta il secondo inserimento quando
  due passaggi concorrenti leggono lo stesso conteggio (correzione dopo il KO QA del 5/12).
- R5. Finiti i tentativi non si fa altro: resta la via board già esistente (Inbox, AGE-6372). Non si cancella,
  non si approva e non si respinge niente in automatico.
- R6. Negativi: l'assegnatario non viene mai risvegliato da questa ripresa. Non si sveglia nessuno se c'è già
  una wake o un run vivo dell'approvatore sul task, se la richiesta non è più pending, se il task è
  done/cancelled o nascosto, o se l'approvatore è board/utente (nessun `approvatoreIndicato`). Un'attesa deliberata
  con monitor, blocker o interazione sul task non viene toccata: la ripresa sveglia solo l'approvatore, mai
  l'assegnatario, e non modifica lo stato del task. Il lavoro dell'assegnatario dall'esito incerto non viene
  duplicato.

## Clarify

- Perché non usare `approvalId` nel contesto del run? La promozione di una wake differita ricostruisce il
  contesto e lo perde: il run `cadbd13d` aveva solo issueId e wakeReason. La prova si legge quindi dal database
  (approvazioni pendenti del task con quell'approvatore), non dal contesto.
- Perché non cambiare `disposition-repair.ts` per non contare l'approvazione come attesa durevole? L'attesa è
  legittima: chi deve sbloccare è l'approvatore, non l'assegnatario. Risvegliare l'assegnatario duplicherebbe il
  suo lavoro senza sbloccare niente.

## Plan

1. `server/src/services/verification-approver-wake.ts`: helper sul database (`isPendingVerificationApprover`,
   `listPendingAgentVerificationRequests`) e una decisione pura (`decideVerificationApproverRewake`).
2. `run-dispatch/domain/policy.ts`: nuovo fatto `isPendingVerificationApproverWake` in `QueuedRunFacts` e in
   `decideIssueOwnership`.
3. `run-dispatch/adapters/postgres.ts`: calcolo del fatto in `loadStalenessFacts`, solo per
   `wakeReason=verification_change_requested` e agente diverso dall'assegnatario.
4. `recovery/service.ts`: `reconcileStrandedVerificationApprovers()`, chiamata all'inizio di
   `reconcileStrandedAssignedIssues`, con il contatore `verificationApproverRewoken`.

## Tasks

- T1 (test rosso) `policy.test.ts`: l'approvatore pendente passa; senza il fatto resta `issue_assignee_changed`.
- T2 (test rosso) `verification-approver-wake.test.ts`: la decisione pura copre limite, attesa minima, percorso
  vivo e richiesta decisa.
- T3 (test rosso, embedded postgres) `verification-approver-wake.db.test.ts`: dispatch reale con approvazione
  pending (non cancellato), con approvazione decisa (cancellato), con un altro agente (cancellato); la recovery
  sveglia l'approvatore una volta, non due nello stesso passaggio, non oltre il limite e mai l'assegnatario.
- T3b (test rosso, embedded postgres, dopo il KO QA): due passaggi concorrenti con una coda che scrive davvero
  in `agent_wakeup_requests` accodano un solo tentativo `:2`; con monitor programmato, blocker o interazione
  pendente l'assegnatario non riceve wake e stato, assegnatario e monitor del task restano uguali.
- T4 implementazione, T5 typecheck e test mirati su agenzia-build.

## Analyze

- Sicurezza: il fatto è vero solo se c'è un'approvazione pending della stessa company e dello stesso task che
  nomina proprio quell'agente. Nessun agente può farsi ammettere su un task altrui con un wakeReason inventato.
- Concorrenza: `enqueueWakeup` da solo non deduplica la chiave. La garanzia è l'indice univoco parziale sulla
  chiave del tentativo; l'inserimento rifiutato annulla la sua transazione e non conta come wake.
- Schema: solo l'indice della migrazione 0336, sul modello degli indici `issue_disposition_repair:%` e
  `issue_review_path_lost:%`. Nessun timer esterno.
