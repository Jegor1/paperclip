# AGE-7561 · Costs page: plan quotas (80%) and subscription trend

## Specify
Source: CTO spec (AGE-4949 `spec-cruscotto-limiti`) and Design decision (AGE-7559 `decisione-ux`).

On the Costs page, after the existing budget tiles (Overview tab, first block):
1. **Plan quotas · provider data**: one card for Claude · Anthropic and one for Codex · OpenAI, each with
   the "5 hours" window before the "Week" window. Per window: used percent as text (79.9% stays 79.9%),
   0–100 bar with the 80% mark, reset time when reported, otherwise "Reset time not available".
   Card footer: source and "Updated <date, time, TZ>" (or "Last update not available").
2. **Warning from 80% inclusive** per window: text + icon, right under that window, never colour-only.
   Changes are announced through a `polite` live region, not on unchanged refreshes.
3. **States**: missing percent (no bar, no 0%, no warning); account not connected (whole card empty state,
   no percent); permission denied (no reconnect invitation); provider unavailable.
4. **Plan quota history**: points from `GET /costs/quota-history` (AGE-7565), per provider, two series
   (5 hours, Week), fixed 0–100 scale, 80% reference line, no interpolation; observed period per series
   ("Observed from … to …"); days before the first reading labelled "No readings", never 0%;
   accessible table of readings. Empty state: "Quota history not available yet…".
5. **Agent usage via subscription · last 7 days**: from `GET /costs/subscription-trend` (AGE-7560),
   daily bars Claude/Codex (distinct pattern, not only colour), axis "Tokens", seven UTC dates,
   accessible table date | Claude tokens | Claude runs | Codex tokens | Codex runs. "Not the remaining
   plan quota." Zero days show "0 tokens · 0 runs"; endpoint failure shows "unavailable", no chart.

## Clarify (decisions)
- Language: the Costs page is hardcoded English (no i18n keys); texts are faithful English renderings of
  the Design's Italian texts, to keep the page consistent.
- Window matching: 5 hours = Claude "Current session" / Codex "5h limit"; Week = Claude
  "Current week (all models)" / Codex "Weekly limit". Other windows (Sonnet/Opus only, Credits) stay in
  the Providers tab.
- Multiple accounts per provider: one card block per account inside the provider card.
- Token total of the trend = input + cached input + output.

## Analyze
- No backend changes: both endpoints and their client functions already exist on develop.
- No invented zeros: percent `null` → unavailable; trend error → unavailable; history days without
  readings → "No readings".
- Risk: Providers tab keeps its existing ProviderQuotaCard; this section is additive.
