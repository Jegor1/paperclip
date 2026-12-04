# AGE-6371: risveglio affidabile dell'approvatore di una richiesta di modifica della Verifica

Parent: AGE-6362. Fatto (4/12): 32 richieste `verification_change` pendenti dal 27/11, una sola decisa. Oggi
`POST /issues/:id/verifica/richieste` chiama `wakeup(approvatore)` con `issueId` del task del richiedente e
`.catch(() => undefined)`: l'approvatore si sveglia (se si sveglia) su un task che non è suo, senza lavoro assegnato,
e un errore non lascia traccia.

## Specify
1. Alla creazione di una richiesta con approvatore indicato, il server crea per l'approvatore **un task suo**
   («Decidere richiesta di modifica della Verifica · <task>»), figlio del task originale, `todo`, priorità alta,
   con nel testo: task originale, ID richiesta, richiedente e vendor, motivo, Verifica attuale, proposta, comando
   esatto di decisione. Il task ha la sua `## Verifica`.
2. Subito dopo sveglia l'approvatore su quel task (`source: assignment`), con nel contesto `issueId` (il task
   dell'approvatore), `taskId`/`verificaIssueId` (il task originale), `approvalId`, `attuale`, `proposta`, `motivo`.
3. Idempotenza: un solo task per richiesta (`originKind=manual`, `originId=<approvalId>`, chiave di idempotenza
   `verification_change_review:<approvalId>`); ripetere il percorso non crea né task né richieste nuove.
4. Fallimento del risveglio: registrato in `approvals.payload.risveglio` (`stato: fallito`, `tentativi`,
   `ultimoErrore`, `ultimoTentativo`) e nel registro attività (`issue.verification_change_wake_failed`), log `warn`.
   Un risveglio riuscito scrive `stato: svegliato` e `lavoroIssueId`.
5. Retry: `POST /api/issues/:id/verifica/richieste/:requestId/risveglio` (richiedente, approvatore indicato o board)
   ripete il percorso idempotente; il giro del server (scheduler heartbeat, al massimo ogni 10 minuti) lo ripete per
   le richieste pendenti con approvatore indicato e `risveglio.stato` diverso da `svegliato` (comprese le arretrate),
   fino a 12 tentativi.
   Ogni tentativo si riserva prima con un solo UPDATE condizionale sulla richiesta (`risveglio.stato=in_corso`,
   `tentativi+1`): passa solo se lo stato non è `svegliato` e non c'è un altro tentativo `in_corso` da meno di 5
   minuti. Due percorsi in parallelo svegliano una volta sola; un retry dopo `svegliato` non fa niente e ritorna lo
   stato registrato. L'esito si scrive solo se il tentativo in corso è ancora quello riservato (QA, KO del 4/12).
6. La decisione resta solo `POST .../richieste/:requestId/decisione` (motivazione >= 30, vendor diverso, invariato).
   Dopo la decisione il task dell'approvatore si chiude (`done`) con un commento `PROVA 1:` che cita esito e
   richiesta.

## Clarify
- Dove: fork Jegor1/paperclip, base `fix/age-5951-verifica-api-ui` (PR #4, contiene il codice della verifica),
  PR verso `agenzia`. In produzione arriva con `genera-patch.sh` / `applica-patch.sh` (solo dist del server).
- Niente nuova `originKind`: `ISSUE_ORIGIN_KINDS` sta in `@paperclipai/shared`, fuori dalla patch della dist del
  server. Si usa `manual` + `originId` (UUID della richiesta, indice `issues_company_origin_idx`).
- Nessuna migrazione: lo stato del risveglio sta nel payload jsonb della richiesta (merge `||`, solo se pending).
- Un `wakeup` che non accoda niente (risultato nullo) conta come fallito: va ritentato.

## Plan
- `server/src/services/verification-approver-work.ts`: `verificationApproverWork(db, deps)` con
  `ensure(approvalId)` e `retryPending({ now, limit })`.
- `routes/issue-verification.ts`: la creazione chiama `ensure` (non più il wake fire-and-forget); nuova rotta
  `/risveglio`; dopo la decisione chiude il task dell'approvatore.
- `routes/issues.ts`: dipendenze (`createIssue`, `closeIssue`, `wakeup` iniettabile per i test).
- `index.ts`: `retryPending` nel tick dello scheduler, throttle 10 minuti.

## Tasks
1. Test (rosso): richiesta da agente → task assegnato all'approvatore + wake con contesto; decisione via endpoint
   con vendor nel payload; wake che fallisce → `risveglio.stato=fallito` + attività; retry → svegliato, stesso task,
   una sola richiesta; retry ripetuto dopo `svegliato` → nessun wake in più; due `ensure` concorrenti + giro →
   un solo task, un solo wake, stato finale `svegliato`.
2. Servizio + rotte + scheduler (verde).
3. Typecheck del server, suite verifica esistente, patch dist rigenerabile.

## Analyze
- Rischio: il giro crea in una volta i task per le 32 arretrate (limit per giro 10): voluto, è il punto 3 di AGE-6362.
- Rischio: approvatore in pausa o senza budget → wake nullo → ritenti fino a 12, poi resta `fallito` visibile.
- Sicurezza: la rotta di retry non decide niente; i controlli di vendor restano in `decide`.
