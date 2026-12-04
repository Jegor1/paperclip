# AGE-6373 · Ritiro motivato di una request_board_approval

## Specify
Una `request_board_approval` superata resta `pending` nella coda della board (es. `f0a4ba26…`, Sbloccatore, dal 4/11).
Oggi solo la board può chiuderla (approve/reject), attribuendole una decisione che non ha preso.
Serve un ritiro da parte del richiedente originale, motivato e tracciato, che chiuda la richiesta senza decisione della board.

## Clarify
- Chi: solo l'agente `requestedByAgentId`. Board, utenti e altri agenti: 403, richiesta invariata.
- Cosa: solo `type = request_board_approval` (altri tipi: 422), solo `status = pending`.
- Motivazione: `reason`, almeno 30 caratteri dopo il trim (sotto: 400).
- Esito: `status = cancelled`, `decisionNote = reason`, `decidedAt = ora`, `decidedByUserId` resta `null`.
- Audit: activity `approval.withdrawn`, actor agente richiedente, `details = { type, reason }`, con `runId`.
- Idempotenza: ritiro ripetuto su richiesta già `cancelled` → 200 con la richiesta, nessun secondo audit.
  Richiesta già decisa (`approved`, `rejected`, `revision_requested`) → 409, niente audit.
- Run di sola recovery di stato: 403 come le altre mutazioni delle approval.

## Plan
- `packages/shared`: `withdrawApprovalSchema` (`reason` trim, min 30) ed export.
- `server/src/services/approvals.ts`: `withdraw(id, agentId, reason)`, update condizionato
  (id, tipo, `pending`, richiedente) in un'unica istruzione: niente corse con approve/reject.
- `server/src/routes/approvals.ts`: `POST /approvals/:id/withdraw` con i controlli sopra; se l'update
  condizionato non tocca righe rilegge lo stato (cancelled → 200, altro → 409) e non scrive audit.

## Tasks
1. Test di route (rossi): chiusura + audit, permesso altro agente, board, motivazione corta, tipo, già decisa,
   idempotenza, corsa concorrente.
2. Schema condiviso. 3. Metodo di servizio. 4. Route. 5. Test verdi + typecheck.

## Analyze
Copre le due condizioni di Verifica del task: test 1 (chiusura con motivazione ≥30 e audit al richiedente)
e test 2 (altro agente respinto, `withdraw` non chiamato, nessun audit).
Nessuna migrazione: lo stato `cancelled` esiste già in `APPROVAL_STATUSES`.

## Revisione dopo KO QA (4/12)

- Ritiro e audit `approval.withdrawn` stanno nella stessa transazione in `approvalRecords.withdraw`; l'evento live si pubblica dopo il commit. Se l'audit fallisce la richiesta resta `pending` e un nuovo ritiro la chiude con audit.
- `requestRevision` aggiorna solo se `status = pending`; a zero righe risponde 422 e non sovrascrive un ritiro concorrente.
- Test di persistenza su Postgres embedded: `server/src/__tests__/approval-withdraw-persistence.test.ts` (rossi sul commit `a4c7c10`, verdi dopo la correzione).
