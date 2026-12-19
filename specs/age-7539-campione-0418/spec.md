# AGE-7539 · Campione operativo limitato per la migrazione 0418

## Specify
Tool del progetto che, con accesso DB in sola lettura, seleziona in modo limitato sette task operativi che
coprono i casi di AGE-7521, esporta solo `issues`, riferimenti minimi e `activity_log` pertinente
(con `details._previous.description`), anonimizzati in memoria, nel polmone di agenzia-build; e un comando
che importa il campione in un DB isolato fermo al journal 0333 e applica 0334–0418 confrontando le attese.

## Clarify (decisioni prese)
- Niente UUID preassegnati (decisione CTO): il tool sceglie i casi a pagine, dai task più recenti, entro limiti dichiarati.
- Casi assegnati dal più raro (4, 2, 3, 7, 6, 5, 1); i casi 1 e 7 richiedono lo storico per sapere se la descrizione è cambiata.
- Storico troncato = «non modificato» non provato: il candidato non vale per il caso 1.
- Timestamp esportati al millisecondo (Date JS): attese calcolate sul campione, quindi coerenti con l'import.
- La 0335 di develop è identica byte per byte alla 0418 della PR #36: il test su develop prova lo stesso SQL.

## Verifica (dal task)
- PROVA 1: commit/ramo e prova con fixture sintetiche dei sette casi, selezione limitata, anonimizzazione e completezza dello storico.
- PROVA 2: output solo dati minimi anonimizzati; connessione sorgente read-only; nessuna credenziale o dato originale in log/file.
- PROVA 3: istruzioni per IT su host autorizzato, o dossier per CIO.
