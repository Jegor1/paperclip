# Plan
- `ui/src/lib/plan-quota.ts`: pure helpers — window matching, warning threshold (`>= 80`), card state
  from `ProviderQuotaResult`, history coverage per series, trend rows/totals.
- `ui/src/components/PlanQuotaDashboard.tsx`: three panels (current quotas, quota history, token trend),
  presentational; data passed in by `Costs.tsx`.
- `Costs.tsx`: two new queries (`quotaHistory`, `subscriptionTrend`), render the dashboard first in the
  Overview tab.
- Tests (TDD): `plan-quota.test.ts` (79.9 / 80 / null / not connected), `PlanQuotaDashboard.test.tsx`
  (render fixtures: warning only ≥80, no "0%" for missing, labels distinguishing provider quota and
  agent tokens, history coverage, trend table).
