# Plan · AGE-8777

1. R1: estendere il servizio che riconcilia gli intent soddisfatti. Usare il provider registrato nel run terminato, l'agente e il tempo di creazione; ritirare con transazione, notifica e audit. Collegare il servizio alla finalizzazione del run e alla manutenzione già esistente per i dati storici.
2. R2: tracciare la provenienza del responsabile nelle due sorgenti del feed. Conservare una voce board soltanto quando il routing verso agente o Sbloccatore non è possibile o l'azione è realmente riservata alla persona. Coprire con test del servizio e della route.
3. R3: mappare i quattro dinieghi, definire capacità esplicite e perimetro dei due ruoli, applicare i controlli in route e servizi, registrare audit. Testare concessione, diniego e revoca delle deleghe.
4. Verificare su agenzia-build con test mirati, ottenere revisione Opus e QA, poi PR verso `develop`. Il rilascio e il conteggio di produzione seguono AGE-8618 e il task di Merge & Deploy.

## Coordinamento

AGE-8750 modifica la coda e l'ammissione delle wake; questa modifica a R1 usa il servizio degli intent e la finalizzazione, senza cambiare la coda. AGE-8770 riguarda la ripresa dei run interrotti: un run interrotto non soddisfa R1. Integrare i branch prima della revisione se toccano gli stessi punti.
