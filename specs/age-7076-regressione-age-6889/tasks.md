# Tasks · AGE-7076

- [x] T1 Branch da develop con merge delle PR #22 e #26.
- [x] T2 Test sequenza completa (R1, R2, R3, R4).
- [x] T3 Test rete di recupero senza wake di assegnazione (R5).
- [x] T4 Prova rossa su develop senza #22/#26 (origin/develop ecf409b937, stesso test):
  sequenza completa ROSSA, `vi.waitFor` scade su "MD has no run yet" (riga 343): dopo la PATCH
  cross-issue MD non ottiene un run; il test R5 passa anche su develop (AGE-7073/7074 già presenti).
- [x] T5 Test mirati su agenzia-build (Postgres embedded, uid non root): 2/2 verdi, 0 skipped.
  Il file di test è escluso da `server/tsconfig.json` (`src/__tests__`), nessun codice applicativo toccato.

## Analyze
- Copertura: R1→T2 (asserzioni intermedie su deferred, run queued del CIO, lock nullo), R2→T2,
  R3→T2 (prima e dopo i passaggi), R4→T2 (ciclo di due passaggi), R5→T3, R6→Postgres embedded.
