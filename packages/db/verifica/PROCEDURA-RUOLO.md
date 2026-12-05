# Ruolo DB per crea-task (AGE-6935)

Questa procedura riguarda `verifica.issue_verifiche` della migrazione 0335. Il ruolo
applicativo legge la Verifica; `paperclip_crea_task` la scrive tramite il servizio
autorizzato. `paperclip_verifica_owner` possiede gli oggetti ed è `NOLOGIN`.
Il ruolo dedicato non è membro del ruolo app, né il ruolo app è membro del ruolo
dedicato o del proprietario. La funzione diagnostica `stato_confine` e la guardia
DDL restano di proprietà dell'amministratore DB perché leggono `pg_authid` e
gestiscono un event trigger.

## Ambiente di prova

1. Su agenzia-build, creare una copia di prova in `/home/agenzia/polmone/` o un
   container `prova-AGE-6935-*` con rimozione automatica. Applicare la migrazione
   0335 come ruolo app. Non usare dati o credenziali di produzione nel container.
2. Con il meccanismo DB dedicato dell'ambiente di prova, applicare
   `irrigidisci.sql` come amministratore indicando `app_role`. Lo script crea i
   due ruoli, normalizza gli attributi di eventuali ruoli preesistenti, revoca
   membership e privilegi residui, poi concede solo i privilegi elencati.
3. Sicurezza fornisce la credenziale del servizio tramite input nascosto o file
   leggibile soltanto dall'utente del servizio. Da root sulla macchina del
   servizio, eseguire `password-crea-task.sh`: non accetta password negli
   argomenti o nell'ambiente. Configurare il servizio perché il file della
   connessione dedicata sia `0400`/`0600`, di un utente diverso da quello degli
   agenti e non accessibile al ruolo app.
4. Con la connessione **del ruolo app**, eseguire `controlla-confine.sh` e
   conservare nel task soltanto le righe diagnostiche. Tutte devono riportare
   `t`; in particolare proprietario, assenza di membership, app in sola lettura,
   scrittura dedicata e password SCRAM. Eseguire `prova-ruoli-6935.sh` sul
   fixture isolato con autenticazione SCRAM dei due ruoli: app INSERT e UPDATE
   devono ricevere `42501`, il servizio deve completare INSERT e UPDATE.
   `prova-confine.sh` copre anche lo storico e accetta soltanto nomi PGSERVICE
   per le tre connessioni; il file dei servizi e `.pgpass` restano `0600` nel
   polmone di agenzia-build e si rimuovono a fine prova.

## Produzione e avvio

L'applicazione della 0335, l'irrigidimento e la rotazione in produzione passano
solo dal tool/API DB dedicato del progetto e dal rilascio Merge & Deploy. **Non
eseguire `psql`, SQL manuale o `ssh agenzia-db` in produzione.** Se il tool non
esiste, registrare il blocco concreto al lead e far predisporre l'operazione
dedicata prima del rilascio.

La sequenza è: backup verificato; migrazione; irrigidimento con `app_role` reale;
provisioning del segreto da Sicurezza; `controlla-confine.sh` con l'identità app;
test delle due identità; attivazione del servizio. Il controllo deve essere un
gate **prima di ogni avvio** del servizio applicativo, con la stessa identità DB
dell'app e `psql -w`, così un confine aperto arresta l'avvio. AGE-6934 deve
integrare questo gate e il controllo dell'isolamento del file credenziale nel
servizio; il controllo manuale del rilascio da solo non basta. Non attivare la
scrittura dedicata prima che il gate e la transazione unica siano disponibili.

## Rotazione

Sicurezza gestisce generazione e distribuzione del nuovo segreto. Durante una
finestra controllata, fermare le scritture crea-task, applicare la nuova password
con `password-crea-task.sh` tramite il meccanismo DB dedicato, aggiornare
atomicamente il file del servizio e riavviare il servizio. Verificare connessione
dedicata e `controlla-confine.sh`, quindi riaprire le scritture. Il precedente
segreto resta nel gestore di Sicurezza solo per l'eventuale ripristino durante la
finestra; il ripristino ripete la stessa sequenza. Non scrivere password, URL con
password, hash SCRAM o contenuti del file in task, log, repository o argomenti
dei processi.

## Privilegi da concordare con AGE-6934

L'attuale ruolo dedicato ha INSERT/UPDATE su `verifica.issue_verifiche` e SELECT
sulle tabelle pubbliche necessarie ai vincoli. Non ha INSERT su `public.issues`:
non può creare il task e la Verifica nella stessa transazione con il codice
attuale. Sviluppo Prodotti definisce il confine transazionale e i privilegi
strettamente necessari; IT aggiorna i GRANT solo dopo quel contratto e una prova
su DB isolato. L'app resta senza scrittura su `verifica`.
