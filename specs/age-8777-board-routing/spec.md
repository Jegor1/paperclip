# Spec · AGE-8777 · richieste automatiche con responsabile

## Problema

Le richieste di connessione AI rimangono aperte anche dopo un successivo giro riuscito dello stesso agente. Il feed Attenzione porta alla board azioni di recupero e blocchi che hanno un agente responsabile. Alcune operazioni amministrative restano disponibili solo alla board anche quando la governance aziendale le delega a Sicurezza o Direzione.

## Requisiti

- R1. Un run riuscito con un fornitore AI ritira gli intent AI pendenti dello stesso agente e fornitore creati prima del run. Non ritira intent di altri agenti, fornitori, finalità, o creati dopo l'avvio. La riconciliazione funziona anche per i run riusciti prima del rilascio, senza inventare approvazione umana.
- R2. `blocker_attention` e `recovery_action` con un agente che può intervenire hanno un percorso di lavoro per quell'agente o lo Sbloccatore; la board vede solo i casi senza percorso agente. Le azioni riservate alla persona rimangono visibili.
- R3. Le capacità delegate per chiavi persistenti, profili tool, riassegnazioni nel ciclo di delega e follow-up su task assegnati a utente si verificano nel software, con perimetro di Sicurezza e Direzione e audit. Un agente fuori delega riceve un diniego.
- R4. Test del fork per ciascun punto, revisione Opus, QA e rilascio tramite procedura del fork. Dopo il rilascio, gli script `cens8771-*.py` riportano zero intent AI obsoleti e zero voci Attenzione con agente responsabile.

## Confini

La riuscita del run è un'osservazione, non un'autorizzazione a installare connessioni o cambiare permessi. I dati e le credenziali non sono copiati nei log o negli intent. I casi che richiedono un atto umano riservato continuano a chiedere una decisione umana.
