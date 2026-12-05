# Tasks

- [x] T1 Test servizio (rosso): dipendenti blocked di un blocker annullato, relazione conservata, negativi (R1, R4, R6)
- [x] T2 Test route (rosso): una wake per dipendente con motivo e ID, nessuna su già annullato o wake esistente (R1, R2, R3, R5, R6)
- [x] T3 Modulo condiviso e metodo di servizio (verde)
- [x] T4 Route PATCH e commento con decisione (verde)
- [x] T5 Suite dei file toccati su agenzia-build, confronto con develop

## Analyze

- Copertura: R1→T1,T2,T4; R2→T2; R3→T2 (nessuna `issue_blockers_resolved`); R4→T1; R5→T2,T3; R6→T1,T2.
- Rischio: mock di `issueService` in altri test senza il nuovo metodo → la route controlla che la
  funzione esista prima di chiamarla.
- Fuori ambito: percorsi via `issueService.update` senza heartbeat (tabella nella spec).
