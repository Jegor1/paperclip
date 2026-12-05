# Tasks

- [x] T1 Test servizio (rosso): dipendenti blocked di un blocker annullato, relazione conservata, negativi (R1, R4, R6)
- [x] T2 Test wake (rosso, 4 falliti su 5): `update` diretto, transazione del chiamante, annullo a cascata, wake esistente (R1, R2, R3, R5, R6)
- [x] T3 Modulo condiviso e metodo di servizio (verde)
- [x] T4 Azione post-commit in `update` e coda nel committer nativo (verde); route senza logica propria
- [x] T5 Suite dei file toccati su agenzia-build

## Analyze

- Copertura: R1→T1,T2,T4; R2→T2; R3→T2 (nessuna `issue_blockers_resolved`); R4→T1,T2; R5→T2,T3; R6→T1,T2.
- Tutti i percorsi del censimento passano da `update`; i chiamanti in transazione esterna senza
  coda sono stati controllati uno per uno (spec, censimento).
- Rischio: il committer nativo ora esegue anche `cancel_native_question_run` dopo il commit, come
  fanno già decisioni e tree hold.
