- [x] T1 Diagnosi su dati reali (AGE-6734: hold annullate in loop; AGE-7556: quota todo senza hold).
- [x] T2 Test rossi con PostgreSQL esterno (5 casi del piano).
- [x] T3 Implementazione percorso 1 e percorso 2 (anche monitor quota e retry scheduler), test verdi.
- [ ] T4 Regressione: issue-recovery-actions, recovery-stale-issue-lock-sweep.
- [ ] T5 Typecheck del server, PR verso develop (base PR #71), revisione Opus.

## Analyze
- Copertura: R1-R3 → test 1, 2; R4 → test 3; R5-R7 → test 4, 5.
- Rischio: un crash in loop del processo genera wake ripetute. Mitigazione: budget di 3 affidi in 24 ore per task (R3).
- Rischio: la hold `handed_back` deve restare fuori da `executionBlockerPredicate` e dal fold delle conversazioni:
  stato `resolved`, nessun `automaticRecovery.replay = blocked`.
- Rischio: un run quota interrotto a metà turno può aver fatto azioni. Mitigazione: il retry è una continuazione
  della conversazione (nessun replay di tool call); un workspace non ripristinato resta alla board.
