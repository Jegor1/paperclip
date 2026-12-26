# Tasks

- [ ] T1 Riapplica patch 0010-0013 della Verifica su develop (R base)
- [ ] T2 Test + modulo condiviso: predicato e diff (R1, R4, R6)
- [ ] T3 Test + condizione SQL nella lista board e nei conteggi Dashboard/badge/attention (R1, R2, R3)
- [ ] T4 Test + pannello UI e decisione dedicata, niente pulsanti generici (R4, R5)
- [ ] T5 Filtro difensivo UI su Approvals/Inbox/badge (R6)
- [ ] T6 Typecheck e test mirati su agenzia-build

## Analyze

- Copertura: R1→T2,T3; R2→T3; R3→T3 (test agente); R4→T2,T4; R5→T4; R6→T5.
- Rischio: `issues.ts` usa le approvazioni pendenti del task per la logica di sblocco: non è coda
  board, non si tocca.
- Rischio: l'agente approvatore non deve perdere la lista: la condizione si applica solo ad attori
  non agente.
