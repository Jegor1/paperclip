# Piano
1. Tabella `quota_window_observations` (migrazione 0336, solo CREATE) e schema drizzle.
2. `server/src/services/quota-history.ts`: `recordQuotaObservations` (filtra provider e percentuali nulle, `onConflictDoNothing`) e `quotaHistory` (finestra 7 giorni, filtro per account visibili, raggruppamento, coverage).
3. `quota-windows.ts`: registra dopo la lettura riuscita, errore solo come warn senza dati sensibili; `fetchCompanyQuotaHistory` usa `quotaAccounts` dell'utente.
4. Rotta board in `routes/costs.ts`, voce OpenAPI, tipi condivisi, client UI.
5. Test: servizio con Postgres incorporato (R1-R4), rotta con permessi (R5).

## Analisi di coerenza
R1-R3 → passo 2 e test servizio; R4 → passo 2/4; R5 → passo 3/4 e test rotta; R6 → passo 1/3.
