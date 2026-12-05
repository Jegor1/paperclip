# Tasks · AGE-7076

- [x] T1 Branch da develop con merge delle PR #22 e #26.
- [x] T2 Test sequenza completa (R1, R2, R3, R4).
- [x] T3 Test rete di recupero senza wake di assegnazione (R5).
- [ ] T4 Prova rossa su develop senza #22/#26.
- [ ] T5 Test mirati e typecheck su agenzia-build.

## Analyze
- Copertura: R1→T2 (asserzioni intermedie su deferred, run queued del CIO, lock nullo), R2→T2,
  R3→T2 (prima e dopo i passaggi), R4→T2 (ciclo di due passaggi), R5→T3, R6→Postgres embedded.
