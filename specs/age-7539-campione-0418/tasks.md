# Tasks
- [x] T1 test anonimizzazione (struttura, lunghezze, sezioni, nessun testo originale)
- [x] T2 test selezione limitata a pagine dei 7 casi + diagnosi con limiti stretti e con company senza casi
- [x] T3 test connessione read-only (INSERT → 25006, nessuna riga scritta)
- [x] T4 test export via CLI: file e log senza ID/testi/URL, storico completo caso 7 (4/4 righe, 3 modifiche)
- [x] T5 test import su DB vuoto fermo a 0333, poi 0334+ → conteggi = attese; DB non vuoto rifiutato
- [x] T6 LEGGIMI con istruzioni IT

## Analyze
Copertura: ogni condizione di `## Verifica` ha un test (T1–T5) o il documento (T6). Rischio residuo: serve
un utente DB di sola lettura raggiungibile da agenzia-build (capacità di IT, non del tool).
