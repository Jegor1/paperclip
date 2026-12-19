# Piano
1. Test rossi: unità (classificatore), integrazione su DB (gate pre-dispatch, stop pulito, prova CAS), drain di shutdown.
2. `pre-dispatch-execution-wait.ts`: aggiungere `preDispatchCancellationPredicate` e `isPreDispatchCancellationVerified`,
   ed estendere l'esclusione retroattiva delle recovery action.
3. `legacy-execution-recovery.ts`: esenzione `isCleanShutdownInterruption` (sincrona), controllo risorse nel
   percorso WithEvidence, `recordShutdownInterruptionProof` con CAS.
4. `run-completion.ts`: quando lo shutdown vince il CAS, salvare solo la prova.
5. Test verdi più le suite collegate, e typecheck su agenzia-build.
