# AGE-7180 — Attese deliberate senza target: owner, deadline interna, escalation

Origine: diagnosi AGE-7165 (causa D). Alla fotografia 2026-12-05T10:43Z: 32 azioni `deliberate_wait_without_target` attive, 28 orfane o oltre scadenza.
Commit in produzione verificato da `/api/health`: `1b4c803816e8`. Base della patch: `develop` (`f6cfde16d`).

## Cause trovate nel codice

1. **Reconcile lascia scadere azioni agent-owned** (esempio AGE-4525, azione `d7fc32af`). `reconcileActiveRecoveryActions` → `reconcileDispositionRepair` → `decidePersistedLegacyContinuation` ritorna `skip` quando l'ultimo run legato all'azione è stato annullato da un operatore (`isOperatorCancelledRun`, gate `stopped`), quando il run è `succeeded` senza disposizione e l'episodio è esaurito (2/2), o quando una wake in coda oltre la scadenza conta come percorso attivo. In tutti i casi la riga resta `active`, owner agente, `timeoutAt` nel passato: nessuno la riprende. `timeoutAt` è l'istante del retry, non una deadline di responsabilità.
2. **L'escalation board azzera owner e deadline.** `escalateDispositionRepair` scrive `ownerType=board, ownerAgentId=null, timeoutAt=null, maxAttempts=null`: nessun agente la possiede e nessun monitor la rilegge (`reconcileActiveRecoveryActions` fa `continue` sulle righe board).

## Modello

Nessuna migrazione di schema: si usano colonne esistenti.

| Campo | Significato |
|---|---|
| `ownerType=agent`, `ownerAgentId` | responsabile corrente della disposizione |
| `evidence.internalDeadlineAt` | deadline interna persistita (ISO). Se assente vale `timeoutAt`; se anche questo è assente/passato, l'azione è **già dovuta** |
| `evidence.escalation` | `{ level, path: [agentId…], reason, at }`, usata anche per evitare cicli |
| `wakePolicy.type` | `deadline_escalation` dopo un'escalation per deadline |
| `nextAction` | testo esplicito per il nuovo owner: scegliere una disposizione (terminale, bloccata con `Blocked by`, monitorata, in attesa tipizzata) |

Finestra: `DELIBERATE_WAIT_DEADLINE_MS` = 15 minuti dalla classificazione (`createdAt`), non dall'istante del retry (AGE-12513; era 2 ore). Una deadline armata a `createdAt + finestra` già passata porta a escalation subito, anche con run in coda.
Il reconciler accorcia le deadline interne precedentemente armate a due ore per il primo tentativo. Le escalation successive mantengono la propria finestra dalla presa in carico del nuovo owner.

## Monitor (server)

`sweepDeliberateWaitDeadlines` è invocato dal reconcile (`reconcileActiveRecoveryActions`, all'avvio e nel giro periodico del server). Per ogni azione attiva `deliberate_wait_without_target`:

1. sorgente `done`/`cancelled` → risolta (`source_terminal`);
2. percorso valido sul sorgente (esecuzione attiva o attesa durevole) → risolta `restored` (`target_valid`), nessun cambio di owner;
3. deadline assente e `timeoutAt` futuro → **si arma** `internalDeadlineAt = createdAt + finestra` (AGE-12513);
4. run di retry `running`, oppure `queued`/`scheduled_retry` con scadenza futura → attesa; run `queued` oltre la scadenza, `cancelled`, `failed`, `succeeded` senza disposizione → non sono percorsi;
5. deadline scaduta (o assente su owner board = migrazione) → **escalation**.

## Escalation

Destinatario, in ordine: `reportsTo` dell'owner corrente (agente invocabile, non già nel `path`); se `reportsTo` è `null`, l'agente di fallback configurato (`PAPERCLIP_RECOVERY_FALLBACK_AGENT_ID`) con evento audit `issue.deliberate_wait_fallback_owner`; se mancano entrambi → owner board **con** deadline interna e `nextAction` esplicita (mai più `timeoutAt=null`). Il nuovo owner è un agente con nuova deadline, `previousOwnerAgentId` conserva il precedente, `returnOwnerAgentId` resta l'assegnatario sorgente. Il nuovo owner viene svegliato. Il task sorgente non viene mutato per dedurre che il provider abbia eseguito o meno effetti esterni; nessun replay di esiti incerti, nessun timer esterno.

## Idempotenza e concorrenza

L'aggiornamento è un compare-and-swap su `(id, status=active, ownerAgentId, ownerType, evidence.internalDeadlineAt/timeoutAt)`: due server o due giri concorrenti producono una sola escalation, un solo evento audit, un solo wake. Un secondo giro sulla stessa riga è un no-op finché la nuova deadline non scade.

## Migrazione

Le azioni esistenti non vengono cancellate né riscritte in blocco: la prima passata del monitor tratta come dovute quelle con `timeoutAt` passato o assente (board senza deadline incluse, instradate dall'assegnatario sorgente) e le sposta all'owner di escalation con audit.

## Test (red/green)

`server/src/__tests__/deliberate-wait-deadline.test.ts` (embedded Postgres): retry cancellato; run riuscito senza disposizione; coda scaduta (e coda con scadenza futura → attesa); target valido; due sweep concorrenti; fallback con `reportsTo` null; migrazione board senza deadline; idempotenza.
