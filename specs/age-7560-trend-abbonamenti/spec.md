# AGE-7560 · Trend 7 giorni uso abbonamenti Claude/Codex

## Specify
Fonte: decisione CTO in AGE-4949 (`spec-cruscotto-limiti`, punto 3). Il cruscotto limiti deve mostrare
"uso degli agenti via abbonamento" negli ultimi sette giorni, distinto dalla quota del piano.

Requisiti:
1. R1 — `GET /api/companies/:companyId/costs/subscription-trend` restituisce sempre 7 giorni UTC
   consecutivi (oggi incluso), ciascuno con una riga per `anthropic` e `openai`, anche a zero.
2. R2 — Aggrega solo righe del ledger `cost_events` con `billing_type` in
   `subscription_included|subscription_overage` e provider `anthropic|openai`; escluse `metered_api`,
   `unknown`, altri provider e altre aziende.
3. R3 — Per giorno e provider: `inputTokens` (input ordinario, stessa normalizzazione di `byProvider`),
   `cachedInputTokens`, `outputTokens`, `runCount` (run distinti `heartbeat_run_id`). Gli eventi senza `heartbeat_run_id` sono esclusi (trend dei run, rilievo QA).
4. R4 — Solo board con accesso all'azienda e permesso di lettura costi: agente → 403,
   azienda non propria → 403, visibilità costi negata → 403.
5. R5 — Nessuna lettura di credenziali, nessuna scrittura/cancellazione/retention; `quota-windows`
   invariato.

## Clarify
- Giorni in UTC, come il resto delle aggregazioni costi; finestra `[inizio giorno UTC di oggi-6, ora]`.
- Il trend è uso del ledger, non percentuale del piano: nessuna conversione in quota.

## Analyze
R1-R3 → `subscription-trend.test.ts` (embedded Postgres, confronto con somme dirette del ledger);
R4 → `subscription-trend-routes.test.ts`; R5 → diff limitato a sola lettura, nessun file di quota toccato.
