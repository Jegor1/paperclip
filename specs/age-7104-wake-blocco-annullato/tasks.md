# Tasks

- [x] T1 Test servizio (rosso): dipendenti blocked di un blocker annullato, relazione conservata, negativi (R1, R4, R6)
- [x] T2 Test wake (rosso, 4 falliti su 5): `update` diretto, transazione del chiamante, annullo a cascata, wake esistente (R1, R2, R3, R5, R6)
- [x] T3 Modulo condiviso e metodo di servizio (verde)
- [x] T4 Azione post-commit in `update` e coda nel committer nativo (verde); route senza logica propria
- [x] T5 Suite dei file toccati su agenzia-build
- [x] T6 Secondo KO QA, test (rosso, 2 falliti): annullo concorrente dopo una riapertura (R7);
  prima wake che rigetta e secondo dipendente servito (R8)
- [x] T7 Stato sotto blocco (`receiptExisting`) e wake isolate per dipendente con nuovo tentativo
  senza doppioni (verde)
- [x] T8 Test di route con db vero: PATCH e commento/riapertura (R9)

## Analyze

- Copertura: R1→T1,T2,T4; R2→T2; R3→T2 (nessuna `issue_blockers_resolved`); R4→T1,T2; R5→T2,T3,T8; R6→T1,T2; R7→T6,T7; R8→T6,T7; R9→T8.
- Tutti i percorsi del censimento passano da `update`; i chiamanti in transazione esterna senza
  coda sono stati controllati uno per uno (spec, censimento).
- Rischio: il committer nativo ora esegue anche `cancel_native_question_run` dopo il commit, come
  fanno già decisioni e tree hold.
