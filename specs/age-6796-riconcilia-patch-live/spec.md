# AGE-6796 · Riconciliare il fork `agenzia` con la patch live

## Specify
La patch dist installata (linea 2026.1023, `paperclip-patch/v2026.1023.0/COMMIT` = `8e704ab194`) contiene quattro
commit della verifica dei task che sul fork esistono solo fuori da `agenzia`. La PR #11 (requireTaskForWake,
HEAD `9f5a50dc67`) parte da `agenzia`: generata da lì, la nuova dist toglierebbe route e servizi della verifica,
`assertClosingProofs` e la ripresa della catena (19 file JS contro 21). Serve un ramo che tenga tutto: le garanzie
della patch live, PR #3/#7 già su `agenzia` e il fix del wake.

## Clarify
- Base comune dei due rami: `c269ff53d3`.
- Solo nel ramo live: `d16b631d8f` (verifica obbligatoria, AGE-5163), `67b8fb2546` (chiusura vera e catena),
  `84e3708cd5` (revisione AGE-5208), `8e704ab194` (prove verificabili larghe).
- Solo su `agenzia` + PR #11: PR #3 (AGE-5947, migrazione 0335 e script `packages/db/verifica`), PR #7
  (ritiro delle request_board_approval), tre commit del wake (AGE-4226/AGE-6541).
- Nessun file si sposta e nessun modulo cambia nome: il mapping è uno a uno (tabella sotto).
- La migrazione 0335 non ha codice server che la usa (nessun riferimento a `verifica.issue_verifiche` in
  `server/src`) e `applica-patch.sh` patcha solo la dist del server: il rilascio della dist non la esegue.
  Applicarla è un passo IT separato (AGE-6797).

## Plan
Ramo `fix/age-6796-riconcilia-patch-live` dalla HEAD della PR #11, poi `git cherry-pick -x` dei quattro commit
live in ordine. Nessun conflitto. Controlli:
- `git diff 8e704ab194 HEAD` su `routes/issue-verification.ts`, `services/issue-verification.ts`,
  `services/issue-catena.ts` e i loro test: vuoto.
- `git diff 9f5a50dc67 HEAD -- packages server/src/services/heartbeat server/src/__tests__ server/src/routes/approvals.ts`:
  vuoto.
- L'unico file toccato da entrambi i lati è `services/approvals.ts`: `assertNotVerificationChange` (live) resta su
  `requestRevision`, `resubmit` e `decide`; `withdraw` (PR #7) agisce solo su `request_board_approval`, quindi
  una `verification_change` non si può ritirare.
- La catena riprende con `heartbeat.wakeup` che porta `issueId` e `taskId` (`routes/issues.ts`, `resumeChain`):
  non è un wake senza task, `requireTaskForWake` non la ferma.
- Patch dist candidata generata con la stessa logica di `genera-patch.sh` e confrontata file per file con la live.

## Mapping dei file JS della patch live (v2026.1023.0, 21 file)

| file JS | nella candidata |
|---|---|
| index.js, modules/agent-lifecycle/adapters/postgres.js | identico |
| routes/issue-verification.js, routes/issues.js | identico |
| services/agent-execution-stop.js, attention.js, conversation-continuation.js | identico |
| services/execution-blocker.js, execution-recovery-resolution.js, execution-workspaces.js | identico |
| services/explicit-native-continuation.js, heartbeat.js, heartbeat/run-control.js | identico |
| services/issue-catena.js, issue-verification.js, issues.js | identico |
| services/recovery/disposition-repair.js, recovery/service.js, run-secret-redaction.js | identico |
| services/approvals.js | live intera (9 righe +) più `withdraw` e `requestRevision` condizionato (PR #7) |
| services/heartbeat/queue.js | live intera (14 righe +, 1 −) più `requireTaskForWake` (PR #11) |
| routes/approvals.js (nuovo) | `POST /approvals/:id/withdraw` (PR #7) |

## Tasks
1. Ramo e cherry-pick dei quattro commit live. 2. Diff di controllo sopra.
3. Su agenzia-build: due test del wake, `issue-verification.test.ts`, `issue-catena.test.ts`, test del ritiro,
   `scheduling.test.ts`, `tsc --noEmit` del server. 4. Patch dist live rigenerata (deve coincidere con quella
   installata) e candidata; manifest per file. 5. PR verso `agenzia`.

## Analyze
Copre le quattro condizioni della Verifica di AGE-6796: PR con nuova HEAD e collegamenti (route, `assertClosingProofs`,
`resumeChain`); confronto dist con ogni file live; test su agenzia-build; migrazione 0335 distinta dal wake,
con piano IT in AGE-6797 da verificare prima del rilascio.
