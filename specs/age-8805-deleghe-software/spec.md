# AGE-8805 · Deleghe software per operazioni amministrative

## Requisiti

- Le chiavi API persistenti degli agenti sono gestibili soltanto dalla board o da un agente con grant esplicito, attivo e limitato all'agente destinatario.
- I profili tool continuano a usare `tools:manage_profiles`, con verifica del perimetro e dell'autorità della persona responsabile a ogni richiesta.
- Un ritorno al creatore di un antenato aperto o la sola riassegnazione della sorgente recovery richiedono una delega specifica, oltre al normale diritto di creare e assegnare il task.
- Il follow-up di un task assegnato a utente richiede una delega specifica per quell'utente e quel task; le richieste prive di delega non mutano il task.
- Le mutazioni delegate scrivono l'agente e la decisione di autorizzazione nell'audit. Revoca e cambio di perimetro hanno effetto alla richiesta successiva.

## Confini

Nessun grant abilita poteri board generali. Le chiavi board personali e i passaggi che richiedono il consenso della persona restano alla board. I controlli si applicano anche quando il chiamante è Direzione o Sicurezza: il ruolo da solo non conferisce accesso.
