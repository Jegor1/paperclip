# Verifica separata (AGE-5947, AGE-5536)

Per il provisioning corrente e la rotazione usare [PROCEDURA-RUOLO.md](PROCEDURA-RUOLO.md).
Le sezioni API/UI sotto descrivono il servizio di AGE-5951, già in `develop` (`server/src/services/verifica-store.ts`).
Resta da integrare in AGE-6934 il gate all'avvio con `controlla-confine.sh` e la transazione unica task+Verifica.

La Verifica di un task non sta più solo nella descrizione: la copia che conta è in `verifica.issue_verifiche`,
e la scrive solo la sessione Postgres `paperclip_crea_task`.

## Cosa c'è

| oggetto | cosa fa |
|---|---|
| `src/migrations/0418_issue_verifica_separata.sql` | schema `verifica`, tabelle, trigger, copia delle Verifiche dei task aperti, elenco da ricontrollare |
| `verifica/irrigidisci.sql` | da superuser, una volta: proprietario senza login, login `paperclip_crea_task`, permessi, guardia sui trigger, `verifica.stato_confine()` |
| `verifica/password-crea-task.sh` | da root sulla macchina di crea-task: mette la password del login, chiesta a terminale o da stdin, mai negli argomenti |
| `verifica/controlla-confine.sh` | passo obbligatorio del rilascio: esce 0 solo se `verifica.stato_confine()` è tutto vero |
| `verifica/prova-confine.sh` | prova con login veri: app rifiutata, crea-task accettato, storico intero oltre i 200 caratteri |
| `verifica/prova-fixture-6935.sql`, `verifica/prova-ruoli-6935.sh` | fixture isolato e test ripetibile dei due ruoli, senza URL con password |
| `verifica/ritira.sql` | da superuser: toglie guardia e trigger su `issues`, i dati restano |

### Tabelle

- `verifica.issue_verifiche`: `issue_id` (chiave), `company_id`, `testo`, `versione`, `origine`
  (`crea-task`, `modifica-approvata`, `migrazione-0335`), `scritta_per_agente_id`, `scritta_per_utente_id`,
  `scritta_da_db`, `scritta_il`, `aggiornata_da_db`, `aggiornata_il`, `approvazione_id`.
- `verifica.revisioni`: una riga per ogni INSERT o UPDATE di descrizione (`campo = 'descrizione'`) e Verifica
  (`campo = 'verifica'`), con `prima` e `dopo` interi, `db_session_user`, `db_current_user`, `txid`,
  `registrata_il`. Solo in aggiunta: UPDATE, DELETE e TRUNCATE rifiutati.
  `attore_dichiarato` viene da `SET LOCAL paperclip.attore = '<agente o utente>'`: è un'indicazione del server,
  il chiamante la può scrivere, quindi non vale come prova d'identità. L'identità certa è `db_session_user`.
- `verifica.da_ricontrollare`: task aperti alla migrazione con descrizione cambiata dopo la creazione
  (`dettagli.modifiche`: chi e quando dall'activity_log, `modificata_da_altri`), più sezioni Verifica, Verifica
  vuota. Chi abbia cambiato la Verifica non si ricava: lo storico vecchio tiene 200 caratteri.

### Il confine

- Il trigger `issue_verifiche_scrittura` accetta INSERT e UPDATE solo se `session_user = 'paperclip_crea_task'`.
  `session_user` non cambia con `SET ROLE` né con variabili di sessione; solo un superuser può cambiarlo.
- DELETE della Verifica: rifiutato a tutti. `issue_id` e `company_id` non si cambiano.
- Dopo `irrigidisci.sql` le tabelle sono di `paperclip_verifica_owner` (senza login): l'app ha solo SELECT;
  la guardia `verifica_guardia_trigger` annulla ogni DDL che toglie, disattiva o mette in replica i trigger.
- Il confine regge solo se il ruolo dell'app non è superuser né ha CREATEROLE o BYPASSRLS.
  `SELECT * FROM verifica.stato_confine(session_user)` lo dice riga per riga.

## Contratto per il subtask API/UI

1. Lettura: `SELECT testo, versione, scritta_il, aggiornata_il FROM verifica.issue_verifiche WHERE issue_id = $1`,
   con la connessione normale dell'app. Se non c'è la riga, il task non ha Verifica.
2. Scrittura: solo dal servizio crea-task, con la sua connessione (`paperclip_crea_task`). INSERT alla creazione
   del task; UPDATE solo con una richiesta di modifica approvata (`origine = 'modifica-approvata'`,
   `approvazione_id`). Il servizio mette `scritta_per_agente_id` / `scritta_per_utente_id`.
3. Ogni scrittura dell'app sulla Verifica dà errore `42501` (`insufficient_privilege`): l'API lo trasforma in 403
   e lo registra come tentativo.
4. Le chiusure (`PROVA n`) contano le condizioni da `verifica.issue_verifiche.testo`, non dalla descrizione.
5. La sezione `## Verifica` nella descrizione resta finché l'API non legge dalla tabella; poi una migrazione
   successiva la toglie dalla descrizione (il testo intero resta in `verifica.revisioni`).
6. Prima di ogni UPDATE della descrizione il server fa `SET LOCAL paperclip.attore = '<id>'` nella stessa
   transazione, così lo storico porta anche l'agente.

## La credenziale di crea-task

Gli agenti girano come utente `agenzia` e leggono tutto quello che legge lui, `config.json` di Paperclip
compreso. La password di `paperclip_crea_task` quindi non va in nessun file leggibile da `agenzia`: sta solo
nel servizio crea-task, su un'altra macchina o in un container con il segreto di root, e gli agenti lo chiamano
con il loro token.

`irrigidisci.sql` crea il login senza password: finché non c'è, nessuno entra come `paperclip_crea_task`.
La password la mette `password-crea-task.sh`, lanciato da root sulla macchina di crea-task:

```
PGHOST=<db> PGPORT=<porta> PGUSER=<superuser> PGDATABASE=<db> ./password-crea-task.sh
```

La connessione da superuser viene da `~/.pgpass` di root (o `PGSERVICE`), non da URL o `PGPASSWORD`: lo script
rifiuta argomenti, `PGPASSWORD` e `DATABASE_URL`. La password si scrive alla richiesta senza vederla (o arriva
da stdin, per esempio da un file di root: `./password-crea-task.sh < /run/secrets/crea-task`); `\password` di
psql la trasforma in hash SCRAM prima di mandarla, così nel DB e nei log del server non c'è il testo in chiaro.
Non usare mai `ALTER ROLE … PASSWORD '…'` né `psql -v …=<segreto>`: finiscono negli argomenti dei processi,
nella cronologia della shell e con `log_statement` nei log.

## Messa in produzione (Merge & Deploy, IT)

1. Copia del DB, poi la migrazione col rilascio. È SQL puro: nel ramo `develop` precedente era la 0335,
   dopo l'integrazione con `master` è la 0418; sulla linea 2026.1117 è la 0452. Provate la migrazione
   della linea da rilasciare sulla copia del DB.
2. Da superuser: `irrigidisci.sql -v app_role=<ruolo dell'app>`. Se il ruolo dell'app è superuser serve prima
   un altro superuser per l'amministrazione, poi `-v declassa_app=1`.
3. Sulla macchina di crea-task, da root: `password-crea-task.sh`.
4. **Passo obbligatorio**: `controlla-confine.sh` con la connessione dell'app. Se non esce 0 il rilascio si
   ferma: la sola migrazione lascia l'app proprietaria delle tabelle e il confine aperto. Il risultato (le righe
   stampate) va nel task del rilascio.
5. Ritiro: `ritira.sql` e il codice di prima; nessun dato perso.

## API e UI (AGE-5951)

Il server legge la Verifica da `verifica.issue_verifiche` con la connessione ordinaria e invia le scritture
al demone locale tramite il socket Unix `PAPERCLIP_CREA_TASK_SOCKET` oppure, per AGE-12202, tramite
`PAPERCLIP_CREA_TASK_SERVICE_URL` su 127.0.0.1 (`server/src/services/verifica-store.ts`).
Il server non legge il file URL né apre la connessione `paperclip_crea_task`; il demone gira come utente dedicato,
legge il file `PAPERCLIP_CREA_TASK_DATABASE_URL_FILE` e usa la connessione esclusiva.
Nessuna rotta accetta un URL, un ruolo o un attore dal corpo: l'attore è sempre quello autenticato (`req.actor`).
Senza uno dei due servizi il server resta sulla regola di AGE-5163 (sezione nella descrizione, immutabile) e la
tabella, se c'è, è in sola lettura. Con `PAPERCLIP_VERIFICA_SEPARATA=obbligatoria` il server senza servizio non parte.

Con il socket (o con `obbligatoria`) ogni prima scrittura è obbligatoria: la riga si scrive con la connessione
esclusiva prima del commit del task, e se la connessione manca o fallisce (password scaduta, rete) la richiesta
riceve **503** (`verifica_scrittura_fallita`, `verifica_scrittura_non_configurata`) e il task non nasce né cambia.
Non c'è mai un 201/200 senza la riga autorevole. Le due connessioni però non condividono il commit: se dopo la
scrittura il task non arriva al commit (anche nella transazione di chi chiama `create`), la riga resta, e il DB non
la lascia cancellare. Non può diventare la Verifica di un altro testo:

- alla creazione, un nuovo tentativo con lo stesso `issue_id` e lo stesso testo la riusa; con un testo (o
  un'azienda) diverso riceve **409** `verifica_presente_diversa` e la riga resta com'era. Con gli id generati dal
  server la riga resta solo come storico, senza nessun task che la legga;
- su un task che esiste già (prima PATCH, `POST /verifica`) la riga è la sua Verifica autorevole e ogni lettura la
  mostra: lo stesso testo completa la copia nella descrizione, un testo diverso è una modifica (403 o 409).

Le righe senza task si contano con
`select v.issue_id from verifica.issue_verifiche v left join public.issues i on i.id = v.issue_id where i.id is null`.

| percorso | cosa succede |
|---|---|
| `POST /api/companies/:id/issues` (CLI `paperclipai issue create`, `pc.crea_task`) | la sezione `## Verifica` della descrizione diventa la riga in tabella, `origine = 'crea-task'`, nella stessa transazione del task; 503 e nessun task se la scrittura non riesce |
| `POST /api/issues/:id/verifica` `{testo}` | solo prima scrittura, su un task che non ne ha; 409 se c'è già; 503 e niente cambia se la scrittura non riesce |
| `GET /api/issues/:id` e `GET /api/issues/:id/verifica` | campo `verifica` `{testo, fonte, versione, origine, scrittaIl, aggiornataIl}`; la sezione della descrizione è sempre quella della tabella |
| `PATCH /api/issues/:id` senza la sezione | la descrizione ordinaria si salva, il server rimette in fondo la Verifica uguale |
| `PATCH /api/issues/:id` con la sezione uguale | accettato, nessun KO |
| `PATCH /api/issues/:id` con la sezione diversa, doppia, o con un campo `verifica`/`verification` | **403** `verifica_immutabile`, dati invariati, activity `issue.verifica_tamper_rejected` (`campo`, `proposta`, `via`, `tentatoIl`, attore), e per gli agenti un commento di sistema `DEMERITO AGE-n «<agente>» gravità 2: KO Verifica modificata da <agente>` |
| richiesta di modifica approvata (`/verifica/richieste`, AGE-5163) | l'approvazione scrive con la connessione esclusiva, `origine = 'modifica-approvata'`, `approvazione_id`. Se la connessione non è configurata (422) o fallisce, la richiesta torna in attesa e la tabella resta com'era. Dopo la scrittura in tabella la richiesta resta approvata anche se la copia nella descrizione non riesce: ogni lettura riallinea la descrizione alla tabella |

Nell'interfaccia la Verifica sta in un riquadro a sola lettura sopra la descrizione (`IssueVerificaPanel`);
l'editor della descrizione e il riassunto della chat non la contengono più.

### Cosa cambia rispetto alle approvazioni cross-vendor

Con AGE-5163 la Verifica era una sezione della descrizione: la proteggeva solo il controllo del server sulla
PATCH (422), e cambiarla voleva dire una richiesta approvata da un agente di un vendor diverso, che riscriveva
la descrizione. Adesso:

- la Verifica che conta è la riga in tabella, e il DB rifiuta (42501) ogni scrittura che non arrivi dalla
  sessione `paperclip_crea_task`: nemmeno un bug del server o un agente con accesso al DB dell'app la cambia;
- il tentativo da API non è più un semplice errore ma una violazione: 403, registrata, con un KO gravità 2;
- le richieste di modifica restano l'unica strada per cambiarla, con lo stesso approvatore di vendor diverso (o
  Jegor), ma l'approvazione non scrive più la descrizione: scrive la tabella con la connessione esclusiva, e la
  descrizione si allinea. Le richieste approvate prima di AGE-5951 restano valide come storico.

### Prima di accendere la scrittura esclusiva (blocca il rilascio)

Per la scelta C di AGE-8734 il demone deve partire tramite socket activation di systemd: l'unità `.socket`
fornisce un solo descrittore (`LISTEN_FDS=1`) al processo `server/dist/verifica-writer-daemon.js`. Il file URL
deve essere del solo utente del demone, regolare (non symlink) e `0400` o `0600`; il demone rifiuta l'utente
degli agenti. La configurazione del server contiene solo `PAPERCLIP_CREA_TASK_SOCKET` (percorso assoluto) e
`PAPERCLIP_VERIFICA_SEPARATA=obbligatoria`. Se il vecchio `PAPERCLIP_CREA_TASK_DATABASE_URL_FILE` è ancora
nell'ambiente del server, il server rifiuta l'avvio. Il demone accetta soltanto `POST /v1/insert` e
`POST /v1/update-approved` sul descrittore Unix, con richieste limitate a 1 MiB e timeout di 5 secondi.

**Confine da rivedere con Sicurezza prima del rilascio:** server e agenti oggi condividono l'UID `agenzia`.
Un socket accessibile al server tramite permessi Unix è accessibile anche a un agente con lo stesso UID.
Il file URL resta isolato, ma i permessi del socket da soli non autorizzano le due operazioni. Il revisore
deve approvare un controllo aggiuntivo o indicare una separazione degli UID; fino ad allora non attivare il
demone in produzione. Lo script root e l'unità systemd sono nel task IT separato.

Finché il demone non è attivo, il server gira senza il socket: valgono la regola della descrizione e il 403
con KO, e la tabella resta quella copiata dalla migrazione.

### Registro del merito

`impiegato.py` attribuisce una `VALUTAZIONE … KO` a chi ha chiuso il task, e solo a task chiuso, quindi non serve
qui: il KO deve andare all'agente che ha provato a cambiare la Verifica, anche a task aperto. Il server perciò
scrive il KO nel formato `DEMERITO AGE-n «<agente>» gravità 2: KO Verifica modificata da <agente>`, come commento
di sistema (`author_agent_id` nullo). `impiegato.py` lo legge come demerito del board e lo dà all'agente nominato.
Lo conta una volta sola per commento (`commento_id`), e il server scrive un commento per ogni tentativo respinto.
Il commento non contiene una riga `VALUTAZIONE`, così il KO non finisce anche su chi ha chiuso il task.

### Servizio crea-task separato (AGE-12202, opzione 2)

Server e agenti girano come lo stesso utente, quindi la credenziale non può stare nel server. Sta in un piccolo
servizio sulla stessa macchina (`server/src/services/crea-task-service.ts`, avvio `server/dist/crea-task-main.js`)
con un utente di sistema suo. Il server lo chiama via HTTP su 127.0.0.1 (`PAPERCLIP_CREA_TASK_SERVICE_URL`): cambia
solo `configureVerificaWriterFromEnv`. Con l'URL il server non apre più nessuna connessione `paperclip_crea_task`
e il controllo `assertCredentialIsolated` non serve (nessun file di credenziale lato server); la scrittura è
sempre obbligatoria (nessun task con Verifica nasce se il servizio non risponde: 503).

Il servizio non si fida del chiamante, perché gli agenti arrivano a 127.0.0.1 come il server. Ogni scrittura è
ricontrollata nel DB, con la sua connessione:

- `POST /verifica/update-approved`: serve una richiesta `verification_change` approvata, collegata a quel task e a
  quell'azienda, con quel testo come proposta, che parte dalla Verifica attuale (una richiesta già applicata non
  si ripete), decisa dalla board o da un agente di vendor diverso dal richiedente (non il richiedente stesso);
- `POST /verifica/insert`: la riga non deve esserci già. Il task o non esiste ancora (creazione, commit dopo la
  scrittura), o è nato da meno di 5 minuti e la Verifica coincide con la sua descrizione nel DB, oppure serve
  `approvalId` di una richiesta approvata valida. Un agente che chiama a mano non sceglie una Verifica diversa per
  un task appena nato. `POST /verifica` su un task vecchio senza riga richiede la richiesta approvata.

Per Sicurezza e IT:

| cosa | valore |
|---|---|
| utente di sistema | `paperclip-crea-task` (`useradd --system --no-create-home --shell /usr/sbin/nologin`), né `agenzia` né l'utente del server |
| credenziale | `/etc/paperclip/crea-task-db-url`, root:root `0600`, contiene l'URL `postgres://paperclip_crea_task:<password>@<host>:<porta>/<db>`; entra nel servizio con `LoadCredential=crea-task-db-url:` (`$CREDENTIALS_DIRECTORY/crea-task-db-url`, solo di quell'utente) |
| unit systemd | `packages/db/verifica/crea-task.service.example` |
| variabili del servizio | `PAPERCLIP_CREA_TASK_PORT` (default 3199); in alternativa alla credenziale systemd `PAPERCLIP_CREA_TASK_DATABASE_URL_FILE` |
| variabili del server | `PAPERCLIP_CREA_TASK_SERVICE_URL=http://127.0.0.1:3199` e `PAPERCLIP_VERIFICA_SEPARATA=obbligatoria`; il server non deve avere `PAPERCLIP_CREA_TASK_DATABASE_URL_FILE` |
| ascolto | solo 127.0.0.1 (il codice rifiuta altri indirizzi) |
| password del ruolo | `password-crea-task.sh` da root, come prima; poi `controlla-confine.sh` |
