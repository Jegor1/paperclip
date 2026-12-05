# Piano
1. Tipi condivisi `SubscriptionUsageTrend*` in `packages/shared/src/types/cost.ts` + export.
2. `costService.subscriptionTrend(companyId, now)` in `server/src/services/costs.ts`: una query
   raggruppata per `date_trunc('day', occurred_at at time zone 'UTC')` e provider, poi riempimento 7×2.
3. Route `GET /companies/:companyId/costs/subscription-trend` con `assertBoard`, `assertCompanyAccess`,
   `assertCompanyCostReadAllowed`.
4. Client UI `costsApi.subscriptionTrend` (solo API, la disposizione la decide il Design).
