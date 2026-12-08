# AGE-7104 · Wake dei dipendenti quando un blocco viene annullato

## Specify

Un blocker `cancelled` non risolve i dipendenti: `issue_blockers_resolved` parte solo quando il
blocker diventa `done` (`routes/issues.ts`, ramo `becameDone`) e la diagnostica dice che i blocker
annullati restano bloccanti finché la relazione non viene tolta. Oggi i dipendenti ricevono solo il
commento della catena («annullato: il blocco resta, decidi») e nessuna wake: restano fermi
(censimento AGE-7079, causa I: 35 blocchi annullati).

Requisiti:

1. R1 — Quando un issue passa da uno stato diverso a `cancelled`, ogni dipendente `blocked` della
   stessa company, con assegnatario agente, non conversazionale, che conserva la relazione
   `blocks` verso quell'issue riceve una wake.
2. R2 — La wake ha motivo esplicito `issue_blocker_cancelled` (etichetta «blocco annullato»),
   payload e contesto con `issueId`/`dependentIssueId` del dipendente e `cancelledBlockerIssueId`,
   e un'istruzione: decidere se togliere la relazione o sostituire il blocco.
3. R3 — Non si riusa `issue_blockers_resolved` (che significa blocker `done`).
4. R4 — La relazione `blocks` non viene toccata.
5. R5 — Una sola wake per dipendente e per annullamento: deduplica nella stessa richiesta e tra
   richieste con chiave `issue_blocker_cancelled:{dipendente}:{blocker}:{cancelledAt}`
   (wake queued, deferred, claimed o completed già presente = niente nuova wake). Un blocker
   riaperto e annullato di nuovo ha un nuovo `cancelledAt` e quindi una nuova wake.
6. R6 — Nessuna wake se il blocker era già `cancelled`, se il dipendente non è `blocked`, non ha
   un agente assegnatario, o la relazione/il dipendente sono di un'altra company.
7. R7 — La transizione a `cancelled` si riconosce sullo stato letto sotto il blocco della riga
   (`FOR UPDATE`), non sulla lettura precedente alla transazione: se un'altra richiesta riapre il
   blocker e committa prima, il nuovo annullamento sveglia di nuovo (secondo KO QA).
8. R8 — Un errore nella wake di un dipendente non ferma gli altri. Il dipendente fallito viene
   ritentato (3 tentativi in tutto, attesa crescente); prima di ogni nuovo tentativo si cerca la
   wake per chiave, così una wake già registrata non si duplica. Se resta non consegnata, il log
   di errore riporta gli ID; il recupero durevole oltre il processo è il backstop periodico della
   correzione 2 di AGE-7079, che usa la stessa chiave.
9. R9 — Percorsi di route: PATCH a `cancelled` sveglia una volta; un secondo PATCH non aggiunge
   wake. Il commento con decisione porta solo a `done` (approvazione di review) o a `todo`
   (riapertura), mai a `cancelled`: non deve generare questa wake; dopo una riapertura da
   commento un nuovo annullamento sveglia una volta.

## Clarify

- Stati del dipendente: solo `blocked` (il task lo chiede esplicitamente); `todo`/`in_progress`
  hanno già un percorso di lavoro proprio.
- Assegnatario utente: nessuna wake (non c'è un agente da svegliare); resta il commento catena.
- Agente in pausa o dismesso: decide `heartbeat.wakeup`, come per `issue_blockers_resolved`.

## Percorsi che annullano un issue (censimento)

La wake parte da `issueService.update`: ogni transizione da un altro stato a `cancelled` mette in
coda l'azione post-commit `wake_cancelled_blocker_dependents`, eseguita da
`executeIssuePostCommitActions` dopo il commit (subito se `update` apre la propria transazione,
altrimenti dal chiamante che ha passato la coda). La route non ha più logica propria.

| Percorso | Come arriva la wake |
|---|---|
| `PATCH /issues/:id` (route) | `update` sul db, azione eseguita a fine `update` |
| `POST /issues/:id/comments` con decisione di stato (route) | idem |
| `decisions.ts` effetto cancel | coda `postCommitIssueActions`, già eseguita dopo il commit |
| `issue-tree-control.ts` `cancelIssueStatusesForHold` (annullo a cascata) | idem (test di regressione) |
| `pipelines.ts` ritiro dei casi | idem |
| `native-runtime/status-decision-committer.ts` (`toStatus` cancelled) | ora passa la coda e la esegue dopo il commit |
| status card, plugin `issues.update`, `recovery-actions/resolve` | `update` sul db o con coda già eseguita |

Chiamanti con transazione esterna senza coda (verificati): nessuno imposta `cancelled`
(`wake-queue`, `connection-intent-delivery`, `chat-channels`, `issue-thread-interactions`,
`execution-workspaces`, `email-channels`, `native-*` diversi dal committer impostano `todo`,
`blocked`, `in_progress`, `in_review`, `done` o ripristinano lo stato precedente, che non è un annullo nuovo).
