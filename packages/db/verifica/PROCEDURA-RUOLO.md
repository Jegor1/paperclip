# Ruolo DB per crea-task (AGE-6935)

Questa procedura riguarda `verifica.issue_verifiche` della migrazione 0418. Il ruolo
applicativo legge la Verifica; `paperclip_crea_task` la scrive tramite il servizio
autorizzato. `paperclip_verifica_owner` possiede gli oggetti ed è `NOLOGIN`.
Il ruolo dedicato non è membro del ruolo app, né il ruolo app è membro del ruolo
dedicato o del proprietario. La funzione diagnostica `stato_confine` e la guardia
DDL restano di proprietà dell'amministratore DB perché leggono `pg_authid` e
gestiscono un event trigger.

## Ambiente di prova

1. Per i test isolati su agenzia-build, creare una copia di prova in
   `/home/agenzia/polmone/` o un container `prova-AGE-6935-*` con rimozione
   automatica. Applicare la migrazione 0418 come ruolo app. Non usare dati o
   credenziali di produzione nel container. Per il collaudo integrato usare
   invece lo staging Paperclip condiviso; non crearne un secondo.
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

## Staging Paperclip condiviso

1. Controllare `staging stato paperclip` e acquisire il turno solo quando è libero.
   Non fare reset dei dati dummy e non modificare DB o container durante il turno
   di un altro task. Il compose dello staging ha un login PostgreSQL di bootstrap
   (`paperclip_staging`): prima dell'avvio con AGE-6934 verificare che la
   connessione dell'app usi un login **non** superuser, distinto sia
   dall'amministratore delle migrazioni sia da `paperclip_crea_task`. Il solo
   login di bootstrap non soddisfa `verifica.stato_confine`.
2. Applicare le migrazioni di develop (0418 e successive; la 0336 del ramo AGE-6934 non è in develop) con una connessione amministrativa
   separata (`DATABASE_MIGRATION_URL`), poi l'`irrigidisci.sql` compatibile con
   quella migrazione, indicando il vero `app_role`. Il ruolo crea-task deve avere
   soltanto i GRANT necessari alla transazione di creazione/approvazione provata
   da AGE-6934, incluso `INSERT` su `public.issues`. Prima di applicare lo script,
   verificare che nessuna riga di `stato_confine` neghi un GRANT che lo stesso
   script concede: in quel caso correggere lo script versionato e riprovare.
3. La password e il file URL indicato da
   `PAPERCLIP_CREA_TASK_DATABASE_URL_FILE` sono generati e distribuiti da
   Sicurezza; non entrano nel repository, nei task o nei log. Il file deve essere
   montato in sola lettura per il solo processo web. Il login dell'app e quello
   crea-task non condividono credenziali.
4. Con il login app eseguire `controlla-confine.sh`: ogni riga deve essere `t`.
   Verificare anche la connessione dedicata, il rifiuto `42501` della scrittura
   app e una scrittura autorizzata del servizio. Solo dopo far riprendere a
   Sicurezza la verifica health/log e ad AGE-6934 il collaudo UI.

## Produzione e avvio

L'applicazione della 0418, l'irrigidimento e la rotazione in produzione passano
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
