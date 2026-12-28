# Piano · AGE-8414

1. `server/src/services/blocked-path.ts`: `isStructuredUnblockDescriptor`, `findBlockedPath`,
   `assertBlockedHasPath` (422 `blocked_without_path`). Unico punto che decide se un `blocked` ha un percorso.
2. `issueService.create`: dopo `syncBlockedByIssueIds`, se lo stato è `blocked` → `assertBlockedHasPath` (nella transazione: se fallisce non resta nulla).
3. `issueService.update`: dopo `syncBlockedByIssueIds`, se lo stato finale è `blocked`, la scrittura ha un attore
   e tocca il percorso (entrata in blocked, `blockedByIssueIds`, `unblockDescriptor`) → `assertBlockedHasPath`.
   Copre anche il task già `blocked` (varco della route PATCH).
4. `server/src/services/blocked-orphan-repair.ts` + `scripts/repair-blocked-orphans.ts` + `pnpm blockers:repair-orphans`:
   anteprima/`--apply`, ricontrollo sotto lock, `todo` via servizio, commento + activity, un wake per task all'agente.
5. Coordinamento con PR #52 (AGE-8331): file nuovi separati; in `issues.ts` solo due inserti lontani dalle righe
   toccate da #52; i blocchi verso backlog contano come bloccatori aperti e restano alla migrazione di #52.

Analyze: i requisiti della `## Verifica` mappano 1:1 sui test di `blocked-path-invariant.test.ts`
(create 422, update 422 anche se già blocked, riparazione idempotente con wake unico e casi con percorso invariati).
