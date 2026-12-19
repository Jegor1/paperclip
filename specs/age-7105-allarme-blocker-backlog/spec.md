# AGE-7105 · Allarme periodico per blocker in backlog da oltre 3 ore

## Specify

Correzione 2 di AGE-7079. Nel censimento AGE-6898, 42 blocker fermi in `backlog` tenevano in `blocked`
i loro dipendenti senza che nessuno se ne accorgesse: i dipendenti vengono svegliati solo quando il
blocker passa a `done`, e un blocker in backlog non ci arriva da solo.

Requisiti:

1. R1 — Paperclip registra quando un task entra in `backlog` (`issues.backlog_entered_at`): si imposta
   all'ingresso nello stato, resta invariato finché il task rimane in backlog, torna `null` quando
   esce. Vale per ogni percorso di scrittura (API, servizi, import), quindi lo mantiene il database.
2. R2 — Un passaggio periodico (stesso giro del recupero heartbeat) cerca le relazioni `blocks` con
   blocker in `backlog` da almeno 3 ore (soglia fissa, decisione CTO) e dipendente in `blocked`.
3. R3 — Per ogni coppia trovata, il dipendente riceve un commento di sistema e una wake al suo
   agente assegnato. Il commento dice: identificativo del blocker, da quante ore è in backlog e la
   decisione attesa (togliere la relazione, sostituire il blocker, o farlo riattivare dal suo
   responsabile).
4. R4 — Idempotenza per episodio: la chiave è dipendente + blocker + `backlog_entered_at`. Un secondo
   passaggio sullo stesso episodio non scrive un altro commento né un'altra wake. Se il blocker esce
   dal backlog e ci rientra, è un episodio nuovo e può essere segnalato di nuovo.
5. R5 — Nessuna wake per dipendenti senza agente assegnato, con agente di un'altra company, con
   blocker o relazione di un'altra company, nascosti, o sotto una pausa dell'albero.
6. R6 — Il passaggio è limitato a una pagina di candidati per giro, come gli altri passaggi del
   recupero.

## Clarify

- Soglia: 3 ore esatte (≥ 3 h segnala, < 3 h no), allineata al censimento AGE-6898.
- Valore iniziale per i task già in backlog al rilascio: `updated_at` (mai più vecchio dell'ingresso
  reale, quindi al massimo ritarda l'allarme, non lo anticipa).
- Il blocker non si tocca: si avvisa solo chi aspetta. La decisione resta all'assegnatario del
  dipendente.
- Una wake rinviata (agente occupato o in pausa) non viene ritentata a ogni giro: il commento resta
  nel task e la registrazione dell'episodio impedisce doppioni.
