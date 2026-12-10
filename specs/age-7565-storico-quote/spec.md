# AGE-7565 · storico percentuali quote Claude/Codex

Specifica CTO: AGE-4949, documento `spec-cruscotto-limiti` (sezione «Integrazione: due trend distinti»).

## Requisiti
- R1: ogni lettura riuscita delle quote da connessione AI gestita (Anthropic, OpenAI) salva per finestra: provider, identità account non segreta (connessione, grant, hash stabile, etichetta), etichetta finestra, percentuale, reset, fonte, istante di rilevazione.
- R2: finestre senza percentuale numerica non si salvano (mai zero al posto del dato mancante).
- R3: la stessa lettura servita dalla cache di 30 s non si duplica (indice univoco azienda+account+finestra+istante).
- R4: `GET /api/companies/:companyId/costs/quota-history` restituisce le serie degli ultimi 7 giorni, una per provider/account/finestra, in ordine cronologico, con `from`/`to` e `coverage` = periodo realmente osservato (null se vuoto).
- R5: solo board con accesso all'azienda e visibilità costi; solo gli account visibili all'utente (stesso filtro di quota-windows). Agenti: 403.
- R6: migrazione solo additiva; nessuna cancellazione automatica; nessuna lettura o log di credenziali. Un errore di salvataggio non nasconde la quota corrente.

## Chiarimenti
- Le serie iniziano dal rilascio: dati parziali sono attesi, indicati da `coverage`.
- La disposizione grafica è di AGE-7561 (Design): qui solo dati, tipi e client UI.
