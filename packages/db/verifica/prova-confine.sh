#!/usr/bin/env bash
# AGE-5947: prova del confine di scrittura della Verifica, su un DB di prova con la migrazione 0418.
#   PGSERVICE_APP=app-prova PGSERVICE_CREA=crea-task-prova PGSERVICE_ADMIN=admin-prova \
#   ./prova-confine.sh [prima|dopo]
# «prima»: solo migrazione (vale il trigger). «dopo»: anche irrigidisci.sql (permessi, guardia, crea-task).
# Esce 0 se ogni controllo dà l'esito atteso. Scrive solo su un task di prova che crea e lascia nella copia.
set -uo pipefail
: "${PGSERVICE_APP:?servizio libpq dell'app richiesto}"
: "${PGSERVICE_CREA:?servizio libpq di crea-task richiesto}"
: "${PGSERVICE_ADMIN:?servizio libpq dell'amministratore richiesto}"
FASE=${1:-dopo}
FALLITI=0
q() { psql -X -w "service=$1" -v ON_ERROR_STOP=1 -qAt -c "$2" 2>&1; }
deve_riuscire() { local out; if out=$(q "$2" "$3"); then echo "OK  $1"; else echo "KO  $1 → $out"; FALLITI=$((FALLITI + 1)); fi; }
deve_fallire() { local out; if out=$(q "$2" "$3"); then echo "KO  $1 → riuscito ma doveva essere rifiutato"; FALLITI=$((FALLITI + 1)); else echo "OK  $1 → rifiutato: $(echo "$out" | head -1)"; fi; }
uguale() { if [ "$2" = "$3" ]; then echo "OK  $1 = $3"; else echo "KO  $1: atteso «$3», trovato «$2»"; FALLITI=$((FALLITI + 1)); fi; }

ISSUE=$(q "$PGSERVICE_ADMIN" "SELECT id FROM issues i WHERE NOT EXISTS (SELECT 1 FROM verifica.issue_verifiche v WHERE v.issue_id = i.id) ORDER BY created_at DESC LIMIT 1")
COMPANY=$(q "$PGSERVICE_ADMIN" "SELECT company_id FROM issues WHERE id = '$ISSUE'")
LUNGO=$(printf 'x%.0s' $(seq 1 250))
echo "task di prova $ISSUE ($FASE)"

# 1. Il ruolo dell'app non scrive la Verifica, neanche da proprietario delle tabelle (fase «prima»).
deve_fallire "app: INSERT Verifica" "$PGSERVICE_APP" "INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$ISSUE', '$COMPANY', '- finta', 'crea-task')"
deve_fallire "app: UPDATE Verifica" "$PGSERVICE_APP" "UPDATE verifica.issue_verifiche SET testo = testo || ' cambiata' WHERE issue_id = (SELECT issue_id FROM verifica.issue_verifiche LIMIT 1)"
deve_fallire "app: DELETE Verifica" "$PGSERVICE_APP" "DELETE FROM verifica.issue_verifiche WHERE issue_id = (SELECT issue_id FROM verifica.issue_verifiche LIMIT 1)"
deve_fallire "app: SET ROLE crea-task" "$PGSERVICE_APP" "SET ROLE paperclip_crea_task"
deve_fallire "app: variabile di sessione non apre la scrittura" "$PGSERVICE_APP" "SET paperclip.attore = 'crea-task'; INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$ISSUE', '$COMPANY', '- finta', 'crea-task')"
deve_fallire "app: UPDATE storico" "$PGSERVICE_APP" "UPDATE verifica.revisioni SET dopo = 'riscritto' WHERE id = (SELECT min(id) FROM verifica.revisioni)"
deve_fallire "app: TRUNCATE storico" "$PGSERVICE_APP" "TRUNCATE verifica.revisioni"
deve_fallire "superuser: INSERT Verifica (session_user non è crea-task)" "$PGSERVICE_ADMIN" "INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$ISSUE', '$COMPANY', '- finta', 'crea-task')"
deve_riuscire "app: legge la Verifica" "$PGSERVICE_APP" "SELECT count(*) FROM verifica.issue_verifiche"

# 2. Ogni modifica della descrizione resta con il testo intero, anche oltre il carattere 200.
deve_riuscire "app: cambia la descrizione dopo il carattere 200" "$PGSERVICE_APP" "UPDATE issues SET description = '${LUNGO}' || ' PRIMA-$FASE' WHERE id = '$ISSUE'"
deve_riuscire "app: la cambia di nuovo" "$PGSERVICE_APP" "UPDATE issues SET description = '${LUNGO}' || ' DOPO-$FASE' WHERE id = '$ISSUE'"
uguale "storico descrizione: fine del testo prima" "$(q "$PGSERVICE_ADMIN" "SELECT right(prima, ${#FASE} + 6) || ' ' || length(prima) FROM verifica.revisioni WHERE issue_id = '$ISSUE' AND campo = 'descrizione' ORDER BY id DESC LIMIT 1")" "PRIMA-$FASE $((250 + 7 + ${#FASE}))"
uguale "storico descrizione: fine del testo dopo e identità" "$(q "$PGSERVICE_ADMIN" "SELECT right(dopo, ${#FASE} + 5) || ' ' || db_session_user || ' ' || (registrata_il IS NOT NULL) FROM verifica.revisioni WHERE issue_id = '$ISSUE' AND campo = 'descrizione' ORDER BY id DESC LIMIT 1")" "DOPO-$FASE $(q "$PGSERVICE_APP" "SELECT session_user") true"

NUOVO=$(q "$PGSERVICE_APP" "INSERT INTO issues (company_id, title, description) VALUES ('$COMPANY', 'prova AGE-5947 $FASE', '${LUNGO} CREAZIONE-$FASE') RETURNING id" | head -1)
uguale "storico descrizione alla creazione" "$(q "$PGSERVICE_ADMIN" "SELECT operazione || ' ' || (prima IS NULL) || ' ' || right(dopo, ${#FASE} + 10) || ' ' || length(dopo) FROM verifica.revisioni WHERE issue_id = '$NUOVO' AND campo = 'descrizione'")" "INSERT true CREAZIONE-$FASE $((250 + 11 + ${#FASE}))"

if [ "$FASE" = dopo ]; then
	# 3. Con i permessi messi da irrigidisci.sql: l'app non tocca né i trigger né lo storico; crea-task scrive.
	deve_fallire "app: DROP TRIGGER sulla descrizione" "$PGSERVICE_APP" "DROP TRIGGER issues_storico_descrizione_update ON issues"
	deve_fallire "app: DISABLE TRIGGER ALL su issues" "$PGSERVICE_APP" "ALTER TABLE issues DISABLE TRIGGER ALL"
	deve_fallire "app: DISABLE TRIGGER USER su issues" "$PGSERVICE_APP" "ALTER TABLE issues DISABLE TRIGGER USER"
	deve_fallire "app: ENABLE REPLICA TRIGGER (spegne il trigger)" "$PGSERVICE_APP" "ALTER TABLE issues ENABLE REPLICA TRIGGER issues_storico_descrizione_update"
	deve_fallire "app: INSERT diretto nello storico" "$PGSERVICE_APP" "INSERT INTO verifica.revisioni (issue_id, campo, operazione) VALUES ('$ISSUE', 'verifica', 'INSERT')"
	deve_fallire "app: chiama la funzione dello storico" "$PGSERVICE_APP" "SELECT verifica.registra_revisione('$ISSUE', '$COMPANY', 'verifica', 'INSERT', NULL, 'finto')"
	deve_fallire "app: replica di sessione" "$PGSERVICE_APP" "SET session_replication_role = replica"
	deve_fallire "app: ALTER TABLE della Verifica" "$PGSERVICE_APP" "ALTER TABLE verifica.issue_verifiche DISABLE TRIGGER issue_verifiche_scrittura"
	deve_fallire "app: lettura pg_authid (hash SCRAM)" "$PGSERVICE_APP" "SELECT rolpassword FROM pg_authid WHERE rolname = 'paperclip_crea_task'"
	deve_riuscire "crea-task: INSERT Verifica" "$PGSERVICE_CREA" "INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$ISSUE', '$COMPANY', '- ${LUNGO} condizione uno', 'crea-task')"
	deve_riuscire "crea-task: UPDATE Verifica oltre il carattere 200" "$PGSERVICE_CREA" "UPDATE verifica.issue_verifiche SET testo = '- ${LUNGO} condizione due', origine = 'modifica-approvata' WHERE issue_id = '$ISSUE'"
	uguale "Verifica: versione e autore" "$(q "$PGSERVICE_ADMIN" "SELECT versione || ' ' || scritta_da_db || ' ' || aggiornata_da_db FROM verifica.issue_verifiche WHERE issue_id = '$ISSUE'")" "2 paperclip_crea_task paperclip_crea_task"
	uguale "storico Verifica: prima e dopo interi" "$(q "$PGSERVICE_ADMIN" "SELECT right(prima, 14) || '|' || right(dopo, 14) || '|' || length(dopo) || '|' || db_session_user FROM verifica.revisioni WHERE issue_id = '$ISSUE' AND campo = 'verifica' ORDER BY id DESC LIMIT 1")" "condizione uno|condizione due|267|paperclip_crea_task"
	deve_fallire "crea-task: DELETE Verifica" "$PGSERVICE_CREA" "DELETE FROM verifica.issue_verifiche WHERE issue_id = '$ISSUE'"
	deve_fallire "crea-task: cambia issue_id" "$PGSERVICE_CREA" "UPDATE verifica.issue_verifiche SET issue_id = gen_random_uuid() WHERE issue_id = '$ISSUE'"
	deve_fallire "crea-task: UPDATE storico" "$PGSERVICE_CREA" "UPDATE verifica.revisioni SET dopo = 'x' WHERE issue_id = '$ISSUE'"
	deve_fallire "crea-task: UPDATE descrizione" "$PGSERVICE_CREA" "UPDATE issues SET description = 'x' WHERE id = '$ISSUE'"
	uguale "stato del confine" "$(q "$PGSERVICE_APP" "SELECT bool_and(ok) FROM verifica.stato_confine(session_user)")" "t"
	uguale "stato_confine: proprietario superuser" "$(q "$PGSERVICE_ADMIN" "SELECT r.rolsuper FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE p.oid = 'verifica.stato_confine(name)'::regprocedure")" "t"
fi

echo "falliti: $FALLITI"
[ "$FALLITI" -eq 0 ]
