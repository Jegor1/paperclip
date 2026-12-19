# Campione operativo per la prova della migrazione 0418 (AGE-7539)

Tool del progetto che estrae **sette task** dal DB operativo in sola lettura, li anonimizza in memoria e
scrive un file JSON nel polmone; un secondo comando li importa in un database **vuoto e isolato** fermo al
journal 0333 e poi applica le migrazioni successive (0334–0418 sulla PR #36), confrontando i conteggi
di `verifica.issue_verifiche`, `verifica.revisioni` e `verifica.da_ricontrollare` con le attese calcolate.

## Cosa legge dal sorgente (tutto con il query builder Drizzle, niente SQL scritto a mano)

| Lettura | Filtro e limite | Indice usato |
|---|---|---|
| `issues` (id, status, description, created_at) | una company, pagine da `--pagina` (200) dalle più recenti, al massimo `--max-issue` (2000) righe | `issues_company_*` / pk |
| `activity_log` (entity_id, created_at, details) | `entity_type='issue'`, `action='issue.updated'`, solo candidati della pagina, al massimo `--max-attivita-pagina` (2000) righe | `activity_log_entity_type_id_idx` |
| `issues` dei 7 scelti | `id IN (7)` | pk |
| `activity_log` dei 7 scelti | `issue.created` + `issue.updated`, al massimo `--max-storico` (500) per task, più il `count()` per provare la completezza | `activity_log_entity_type_id_idx` |

Se un caso non si trova entro i limiti, o lo storico di un task supera il tetto o non coincide con il
conteggio, il tool **si ferma con DIAGNOSI** (uscita 2), non scrive il file e non allarga la ricerca.

Sola lettura su due livelli: parametro di sessione `default_transaction_read_only=on` e transazione
`READ ONLY, REPEATABLE READ`; prima di leggere controlla che il server risponda `transaction_read_only = on`.

## I sette casi

1. aperto, una sezione «## Verifica» non vuota, mai modificato dopo la creazione
2. aperto, due o più sezioni «## Verifica»
3. aperto, sezione vuota
4. aperto, «## Verifica» dentro un blocco di codice
5. aperto senza Verifica
6. chiuso (done/cancelled) con Verifica
7. aperto, una sezione non vuota, almeno un `issue.updated` con `details._previous.description` dopo la creazione

## Cosa scrive (formato `paperclip-campione-0418/v1`)

- `casi[]`: caso, criterio, ID **pseudonimo**, fatti (status, sezioni, vuota, intestazioni nel codice,
  modifiche della descrizione, classe di lunghezza).
- `completezza_storico[]`: righe esportate e righe nel sorgente per ogni task (devono coincidere).
- `tabelle`: `companies` (1 riga sintetica), `agents` (righe sintetiche dei soli agenti citati),
  `issues` (7 righe, colonne minime), `activity_log` (solo `issue.created`/`issue.updated` dei 7, `run_id` nullo).
- `attese_0418`: i conteggi che la migrazione deve produrre sul campione.

Anonimizzazione: ogni lettera e cifra di titoli, descrizioni e testi nei `details` è sostituita da un
carattere della stessa classe con HMAC su chiave casuale della singola esecuzione (mai salvata); restano
spazi, punteggiatura, segni Markdown, recinti di codice e le righe «## Verifica» identiche, quindi
struttura e lunghezze coincidono con l'originale. UUID → UUID pseudonimi coerenti tra tabelle; attori non UUID
→ `anon-<hash>`. Restano in chiaro solo status, priorità, azioni, chiavi JSON e timestamp (al millisecondo).
Nei log compaiono solo limiti, casi, conteggi e classi di lunghezza; mai ID, testi o URL di connessione.
File scritto con permessi 0600, solo sotto `/home/agenzia/polmone/` (`--out` fuori dal polmone è rifiutato).

## Istruzioni per IT (host autorizzato: agenzia-build, cartella nel polmone)

Prerequisito che solo IT può dare: un utente Postgres **di sola lettura** sul DB di Paperclip, con
`SELECT` solo su `issues` e `activity_log` (es. ruolo `paperclip_campione_lettura`, `default_transaction_read_only=on`),
raggiungibile da agenzia-build. La URL va messa solo nella variabile d'ambiente, mai in file o comandi salvati.

```bash
# 1. copia di lavoro della PR #36 con il tool sopra (nel polmone)
cd /home/agenzia/polmone && git clone -q https://github.com/Jegor1/paperclip.git AGE-7539-prova && cd AGE-7539-prova
git fetch -q origin pull/36/head:pr36 tool/age-7539-campione-0418 && git checkout -q pr36
git cherry-pick origin/tool/age-7539-campione-0418    # solo i file del tool: nessun conflitto con la PR
export PATH=$HOME/.nvm/versions/node/v24.22.3/bin:$HOME/.local/bin:$PATH && pnpm install --frozen-lockfile
cd packages/db

# 2. export in sola lettura (URL dell'utente di sola lettura solo in variabile, non stampata)
read -rs CAMPIONE_SORGENTE_DATABASE_URL && export CAMPIONE_SORGENTE_DATABASE_URL
pnpm exec tsx src/campione-0418/cli.ts esporta --company <uuid della company> --out /home/agenzia/polmone/AGE-7539/campione
unset CAMPIONE_SORGENTE_DATABASE_URL

# 3. import in un Postgres usa e getta, poi 0334–0418 e confronto con le attese
prova-docker run -d --rm --name prova-AGE-7539-db -e POSTGRES_PASSWORD=prova -p 192.168.1.133:55439:5432 postgres:17
export CAMPIONE_DESTINAZIONE_DATABASE_URL=postgres://postgres:prova@192.168.1.133:55439/postgres
pnpm exec tsx src/campione-0418/cli.ts importa --in /home/agenzia/polmone/AGE-7539/campione/campione-0418-*.json --applica-successive
prova-docker rm -f prova-AGE-7539-db
```

Esito: JSON con `ultima_iniziale` = `0333_normal_wild_pack.sql`, `migrazioni_successive` (0334…0418),
`conteggi_dopo`, `attese` e `coerente: true|false` (uscita 1 se non coerente). L'import rifiuta un database
che ha già tabelle o journal, e una destinazione uguale a `DATABASE_URL` o alla URL sorgente.
