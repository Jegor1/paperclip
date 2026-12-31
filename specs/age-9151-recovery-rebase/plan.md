# Piano
- `recovery/service.ts`: `isStructuredProviderQuotaRun`; `releaseLegacyHoldForProviderQuota`
  (presa da #83, solo SQL sulla riga dell'hold con fingerprint `legacy-execution:<run>`);
  chiamata prima di `getExecutionBlocker` nello sweep; guardia `quotaWait` prima di
  `legacyExecutionNeedsReconciliationWithEvidence` per non ricreare l'hold.
- Niente modifiche a `heartbeat/retries.ts` / `scheduling.ts` (coperte da #77).
- Test: `age-8990-recovery-resume.test.ts` ridotto ai casi quota (PostgreSQL embedded).
