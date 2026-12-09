# Piano

## Base

`develop` del fork non contiene le patch della Verifica (0010-0013 in
`agency-infra/paperclip-patch/v2026.1023.0/src`) che girano in produzione: il branch le riapplica
invariate (commit separati) e sopra mette la modifica di questo task.

## Condiviso (`packages/shared/src/verification-change-queue.ts`)

- `VERIFICATION_CHANGE_APPROVAL_TYPE = "verification_change"`.
- `isAgentAddressedVerificationChange({ type, status, payload })`: tipo giusto, stato aperto,
  `payload.approvatoreIndicato` oggetto con `agentId`.
- `verificaLineDiff(attuale, proposta)`: diff per righe (LCS) con righe `uguale|tolta|aggiunta`.

## Server

- `server/src/lib/board-approval-queue.ts`: `boardApprovalQueueCondition()` SQL equivalente al
  predicato condiviso (`NOT (type = 'verification_change' AND status in aperti AND
  jsonb_typeof(payload->'approvatoreIndicato') = 'object')`).
- `routes/approvals.ts` lista: condizione aggiunta quando `req.actor.type !== "agent"`.
- `services/dashboard.ts`, `services/sidebar-badges.ts`, `services/attention.ts` (approvals pendenti
  e approvazione pendente dei task in revisione): condizione aggiunta.

## UI

- `components/VerificationChangeApproval.tsx`: pannello con link task, motivo, attuale, proposta,
  differenza; modulo decisione con motivazione → `issueVerificationApi.decide`.
- `ApprovalCard`: per `verification_change` niente Approve/Reject generici, render del pannello.
- `Approvals.tsx`, `Inbox.tsx`, `useInboxBadge`: filtro difensivo con il predicato condiviso.

## Test

- shared: predicato e diff.
- server (embedded Postgres): dashboard e lista route board/agent.
- UI (jsdom): pannello con task, attuale, proposta, diff, motivo; nessun pulsante generico; invio
  della decisione all'endpoint dedicato.
