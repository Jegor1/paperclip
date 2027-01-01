# AGE-7074 · Promuovere la wake differita orfana, senza duplicati

## Specify

Con AGE-7073 una wake `deferred_issue_execution` più vecchia di 10 minuti e senza holder
(`queued`/`running`/`scheduled_retry`) non conta più come percorso vivo: il recupero dei task fermi
riparte. Ma riparte creando una wake e un run nuovi, mentre la wake orfana resta in coda: al primo
rilascio del lock verrebbe promossa anche lei (doppio lavoro). Caso AGE-7071 / AGE-6889:
un'assegnazione fusa in una wake orfana.

Requisiti:

1. R1 — Per un task `todo` assegnato a un agente B, senza holder e con una wake differita di B più
   vecchia di 10 minuti, il recupero promuove **quella stessa riga** (`queued` + un run `queued`
   collegato via `wakeupRequestId`) e non crea altre wake o run.
2. R2 — La promozione è atomica: lock della riga del task, compare-and-set sullo stato
   `deferred_issue_execution`, controllo degli holder nella stessa transazione. Chi perde la gara
   (sweeper, claim di un run, riassegnazione) non promuove.
3. R3 — Con un holder `queued`/`running`/`scheduled_retry` sul task la wake resta in attesa.
4. R4 — Le wake differite di assegnazione (`source = assignment`) di un ex-assegnatario vengono
   cancellate; non si avvia mai l'agente sbagliato.
5. R5 — Tetto di tentativi per singola wake (`ORPHAN_DEFERRED_PROMOTION_MAX_ATTEMPTS = 3`, contatore
   nel payload): oltre il tetto la wake passa a `failed` e il task va in `blocked` con avviso, invece
   di promozioni illimitate. Wake `failed` e task `blocked` si scrivono nella stessa transazione,
   sotto il lock della riga del task in cui si sono verificati stato, assegnatario e holder: una
   riassegnazione o un secondo sweeper aspettano il lock e non trovano mai il task di B bloccato da A.
6. R6 — Company scope su ogni lettura e scrittura.
7. R7 — Al secondo passaggio il run promosso è il percorso vivo: nessun nuovo run.

## Clarify

- Ambito: task `todo` (caso AGE-6889). `in_progress` e `in_review` restano sui percorsi esistenti
  (continuazione/revisione) e sono fuori da questo task.
- Le wake di menzione di altri agenti (non assegnazione) non sono di un ex-assegnatario: non si
  toccano.
- Wake recente (< 10 min) senza holder: si aspetta, nessun dispatch nuovo.
- Liveness del task bloccante (AGE-7073) è già in `develop` (PR #25); qui si usano le stesse
  costanti (`DEFERRED_WAKE_FRESH_MS`, `DEFERRED_WAKE_HOLDER_RUN_STATUSES`).

## Analyze

- R1, R7 → test d'integrazione `reconcileStrandedAssignedIssues` (due passaggi, un solo run di B).
- R3 → test con holder `running`.
- R4 → test con wake dell'ex-assegnatario: cancellata, nessun run dell'ex-assegnatario.
- R5 → test che ri-differisce la stessa wake: dopo 3 promozioni niente quarta, wake `failed`.
- R2, R6 → query con `company_id`, `FOR UPDATE` sul task e CAS sullo stato.
