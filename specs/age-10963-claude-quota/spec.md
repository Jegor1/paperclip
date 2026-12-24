# AGE-10963 · Quota Claude non leggibile

## Specify
La pagina Costi non mostra la quota residua Claude (finestra 5 ore e settimanale)
e non dice perché.

Diagnosi (journal di `paperclipai.service` dal 12/12/2026): zero righe
`Connected account quota unavailable`, il ramo Claude non arriva mai a
`fetchClaudeQuota`. Quelli che restano sono i rami silenziosi di
`fetchCompanyQuotaWindows`:
1. connessione non `connected` o secret revocato: `credentials_unavailable` senza log;
2. timeout di 20 s: nessun `errorFamily` e nessun log;
3. nessun account Anthropic in abbonamento mentre ne esiste uno OpenAI: nessun
   risultato `anthropic`, quindi la scheda Claude resta senza dati.

Inoltre il setup-token Claude (scope `user:inference`) riceve 403 dall'API usage,
che vuole `user:profile` (`local-ai-credentials.ts`). Oggi è `permission_denied`,
ma la UI mostra lo stesso messaggio generico.

## Requisiti
- FR-1: ogni esito non ok scrive nel log `errorFamily`, provider e una diagnosi ripulita.
- FR-2: il timeout restituisce `errorFamily: "provider_unavailable"`.
- FR-3: un provider fra anthropic e openai senza account riceve un esito esplicito `credentials_unavailable`.
- FR-4: la UI mostra un messaggio per famiglia di errore, mai il testo grezzo del provider.
- FR-5: le credenziali non finiscono mai nei log né nelle risposte.

## Clarify
- Lingua UI: inglese, come il resto della pagina Costi.
- Nessuna lettura del db di produzione: la causa esatta per l'istanza di Jegor
  esce dal nuovo log alla prima apertura della pagina dopo il rilascio.

## Plan
- `server/src/services/quota-windows.ts`: helper `logQuotaFailure`, segnaposto per
  i provider mancanti, famiglia di errore sul timeout.
- `ui/src/lib/quota-refresh.ts`: `quotaErrorMessage(family, provider, hasWindows)`.
- `ui/src/pages/Costs.tsx` e `AccountQuotaPanels.tsx`: usano `quotaErrorMessage`.

## Tasks
1. Test server (falliscono): segnaposto anthropic, famiglia sul timeout, log con famiglia.
2. Test UI (falliscono): messaggio per famiglia.
3. Implementazione, poi typecheck e test.

## Analyze
Copertura: FR-1 → test sul log; FR-2 → test sul timeout; FR-3 → test sul
segnaposto; FR-4 → test su quota-refresh; FR-5 → asserzioni `not.toContain` sul token.
