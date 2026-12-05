#!/usr/bin/env bash
# AGE-5947: prova del confine di scrittura della Verifica, su un DB di prova con la migrazione 0335.
#   URL_APP=postgres://<app>@…/db URL_CREA=postgres://paperclip_crea_task@…/db URL_ADMIN=postgres://<superuser>@…/db \
#   ./prova-confine.sh [prima|dopo]
# «prima»: solo migrazione (vale il trigger). «dopo»: anche irrigidisci.sql (permessi, guardia, crea-task).
# Esce 0 se ogni controllo dà l'esito atteso. Scrive solo su un task di prova che crea e lascia nella copia.
set -uo pipefail
FASE=${1:-dopo}
FALLITI=0
q() { psql "$1" -v ON_ERROR_STOP=1 -qAt -c "$2" 2>&1; }
deve_riuscire() { local out; if out=$(q "$2" "$3"); then echo "OK  $1"; else echo "KO  $1 → $out"; FALLITI=$((FALLITI + 1)); fi; }
deve_fallire() { local out; if out=$(q "$2" "$3"); then echo "KO  $1 → riuscito ma doveva essere rifiutato"; FALLITI=$((FALLITI + 1)); else echo "OK  $1 → rifiutato: $(echo "$out" | head -1)"; fi; }
uguale() { if [ "$2" = "$3" ]; then echo "OK  $1 = $3"; else echo "KO  $1: atteso «$3», trovato «$2»"; FALLITI=$((FALLITI + 1)); fi; }

ISSUE=$(q "$URL_ADMIN" "SELECT id FROM issues i WHERE NOT EXISTS (SELECT 1 FROM verifica.issue_verifiche v WHERE v.issue_id = i.id) ORDER BY created_at DESC LIMIT 1")
COMPANY=$(q "$URL_ADMIN" "SELECT company_id FROM issues WHERE id = '$ISSUE'")
LUNGO=$(printf 'x%.0s' $(seq 1 250))
echo "task di prova $ISSUE ($FASE)"

# 1. Il ruolo dell'app non scrive la Verifica, neanche da proprietario delle tabelle (fase «prima»).
deve_fallire "app: INSERT Verifica" "$URL_APP" "INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$ISSUE', '$COMPANY', '- finta', 'crea-task')"
deve_fallire "app: UPDATE Verifica" "$URL_APP" "UPDATE verifica.issue_verifiche SET testo = testo || ' cambiata' WHERE issue_id = (SELECT issue_id FROM verifica.issue_verifiche LIMIT 1)"
deve_fallire "app: DELETE Verifica" "$URL_APP" "DELETE FROM verifica.issue_verifiche WHERE issue_id = (SELECT issue_id FROM verifica.issue_verifiche LIMIT 1)"
deve_fallire "app: SET ROLE crea-task" "$URL_APP" "SET ROLE paperclip_crea_task"
deve_fallire "app: variabile di sessione non apre la scrittura" "$URL_APP" "SET paperclip.attore = 'crea-task'; INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$ISSUE', '$COMPANY', '- finta', 'crea-task')"
deve_fallire "app: UPDATE storico" "$URL_APP" "UPDATE verifica.revisioni SET dopo = 'riscritto' WHERE id = (SELECT min(id) FROM verifica.revisioni)"
deve_fallire "app: TRUNCATE storico" "$URL_APP" "TRUNCATE verifica.revisioni"
deve_fallire "superuser: INSERT Verifica (session_user non è crea-task)" "$URL_ADMIN" "INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$ISSUE', '$COMPANY', '- finta', 'crea-task')"
deve_riuscire "app: legge la Verifica" "$URL_APP" "SELECT count(*) FROM verifica.issue_verifiche"

# 2. Ogni modifica della descrizione resta con il testo intero, anche oltre il carattere 200.
deve_riuscire "app: cambia la descrizione dopo il carattere 200" "$URL_APP" "UPDATE issues SET description = '${LUNGO}' || ' PRIMA-$FASE' WHERE id = '$ISSUE'"
deve_riuscire "app: la cambia di nuovo" "$URL_APP" "UPDATE issues SET description = '${LUNGO}' || ' DOPO-$FASE' WHERE id = '$ISSUE'"
uguale "storico descrizione: fine del testo prima" "$(q "$URL_ADMIN" "SELECT right(prima, ${#FASE} + 6) || ' ' || length(prima) FROM verifica.revisioni WHERE issue_id = '$ISSUE' AND campo = 'descrizione' ORDER BY id DESC LIMIT 1")" "PRIMA-$FASE $((250 + 7 + ${#FASE}))"
uguale "storico descrizione: fine del testo dopo e identità" "$(q "$URL_ADMIN" "SELECT right(dopo, ${#FASE} + 5) || ' ' || db_session_user || ' ' || (registrata_il IS NOT NULL) FROM verifica.revisioni WHERE issue_id = '$ISSUE' AND campo = 'descrizione' ORDER BY id DESC LIMIT 1")" "DOPO-$FASE $(q "$URL_APP" "SELECT session_user") true"

NUOVO=$(q "$URL_APP" "INSERT INTO issues (company_id, title, description) VALUES ('$COMPANY', 'prova AGE-5947 $FASE', '${LUNGO} CREAZIONE-$FASE') RETURNING id" | head -1)
uguale "storico descrizione alla creazione" "$(q "$URL_ADMIN" "SELECT operazione || ' ' || (prima IS NULL) || ' ' || right(dopo, ${#FASE} + 10) || ' ' || length(dopo) FROM verifica.revisioni WHERE issue_id = '$NUOVO' AND campo = 'descrizione'")" "INSERT true CREAZIONE-$FASE $((250 + 11 + ${#FASE}))"

if [ "$FASE" = dopo ]; then
	# 3. Con i permessi messi da irrigidisci.sql: l'app non tocca né i trigger né lo storico; crea-task scrive.
	deve_fallire "app: DROP TRIGGER sulla descrizione" "$URL_APP" "DROP TRIGGER issues_storico_descrizione_update ON issues"
	deve_fallire "app: DISABLE TRIGGER ALL su issues" "$URL_APP" "ALTER TABLE issues DISABLE TRIGGER ALL"
	deve_fallire "app: DISABLE TRIGGER USER su issues" "$URL_APP" "ALTER TABLE issues DISABLE TRIGGER USER"
	deve_fallire "app: ENABLE REPLICA TRIGGER (spegne il trigger)" "$URL_APP" "ALTER TABLE issues ENABLE REPLICA TRIGGER issues_storico_descrizione_update"
	deve_fallire "app: INSERT diretto nello storico" "$URL_APP" "INSERT INTO verifica.revisioni (issue_id, campo, operazione) VALUES ('$ISSUE', 'verifica', 'INSERT')"
	deve_fallire "app: chiama la funzione dello storico" "$URL_APP" "SELECT verifica.registra_revisione('$ISSUE', '$COMPANY', 'verifica', 'INSERT', NULL, 'finto')"
	deve_fallire "app: replica di sessione" "$URL_APP" "SET session_replication_role = replica"
	deve_fallire "app: ALTER TABLE della Verifica" "$URL_APP" "ALTER TABLE verifica.issue_verifiche DISABLE TRIGGER issue_verifiche_scrittura"
	# AGE-6934: la Verifica nasce solo con il task (trigger issues_verifica_alla_nascita), nella sua transazione.
	deve_fallire "crea-task: INSERT Verifica senza task nuovo né approvazione" "$URL_CREA" "INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$ISSUE', '$COMPANY', '- ${LUNGO} condizione uno', 'crea-task')"
	deve_fallire "superuser: INSERT «creazione» fuori dal trigger" "$URL_ADMIN" "INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$ISSUE', '$COMPANY', '- finta', 'creazione')"
	deve_riuscire "app: task annullato con rollback dopo l'INSERT" "$URL_APP" "BEGIN; INSERT INTO issues (company_id, title, description) VALUES ('$COMPANY', 'prova rollback $FASE', E'x\\n\\n## Verifica\\n\\n- ${LUNGO} condizione uno'); ROLLBACK"
	uguale "rollback: nessun canonico né storico orfano" "$(q "$URL_ADMIN" "SELECT count(*) FROM verifica.revisioni r WHERE r.campo = 'verifica' AND r.dopo LIKE '% condizione uno' AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.id = r.issue_id)")" "0"
	ISSUE=$(q "$URL_APP" "INSERT INTO issues (company_id, title, description) VALUES ('$COMPANY', 'prova nascita $FASE', E'x\\n\\n## Verifica\\n\\n- ${LUNGO} condizione uno') RETURNING id" | head -1)
	uguale "nascita: canonico nella stessa transazione del task" "$(q "$URL_ADMIN" "SELECT origine || ' ' || versione || ' ' || right(testo, 14) FROM verifica.issue_verifiche WHERE issue_id = '$ISSUE'")" "creazione 1 condizione uno"
	# AGE-6934 (0336): crea-task cambia la Verifica solo con un'approvazione verification_change approvata, legata al
	# task e con la stessa proposta; la decisione, il canonico e la descrizione stanno nella stessa transazione.
	deve_fallire "crea-task: UPDATE Verifica senza approvazione" "$URL_CREA" "UPDATE verifica.issue_verifiche SET testo = '- ${LUNGO} condizione due', origine = 'modifica-approvata' WHERE issue_id = '$ISSUE'"
	APPROVAZIONE=$(q "$URL_APP" "INSERT INTO approvals (company_id, type, status, payload) VALUES ('$COMPANY', 'verification_change', 'pending', jsonb_build_object('proposta', '- ${LUNGO} condizione due')) RETURNING id" | head -1)
	deve_riuscire "app: lega la richiesta al task" "$URL_APP" "INSERT INTO issue_approvals (company_id, issue_id, approval_id) VALUES ('$COMPANY', '$ISSUE', '$APPROVAZIONE')"
	deve_fallire "crea-task: UPDATE Verifica con richiesta ancora in attesa" "$URL_CREA" "UPDATE verifica.issue_verifiche SET testo = '- ${LUNGO} condizione due', origine = 'modifica-approvata', approvazione_id = '$APPROVAZIONE', motivo = 'prova del confine' WHERE issue_id = '$ISSUE'"
	deve_riuscire "crea-task: approva, aggiorna oltre il carattere 200 e riallinea la descrizione in una transazione" "$URL_CREA" "BEGIN; UPDATE approvals SET status = 'approved', decided_at = now(), updated_at = now() WHERE id = '$APPROVAZIONE'; UPDATE verifica.issue_verifiche SET testo = '- ${LUNGO} condizione due', origine = 'modifica-approvata', approvazione_id = '$APPROVAZIONE', motivo = 'prova del confine' WHERE issue_id = '$ISSUE'; UPDATE issues SET description = description || ' riallineata', updated_at = now() WHERE id = '$ISSUE'; COMMIT"
	uguale "Verifica: versione e autore" "$(q "$URL_ADMIN" "SELECT versione || ' ' || scritta_da_db || ' ' || aggiornata_da_db FROM verifica.issue_verifiche WHERE issue_id = '$ISSUE'")" "2 $(q "$URL_APP" "SELECT session_user") paperclip_crea_task"
	uguale "storico Verifica: prima e dopo interi, motivo e approvazione" "$(q "$URL_ADMIN" "SELECT right(prima, 14) || '|' || right(dopo, 14) || '|' || length(dopo) || '|' || db_session_user || '|' || motivo || '|' || approvazione_id FROM verifica.revisioni WHERE issue_id = '$ISSUE' AND campo = 'verifica' ORDER BY id DESC LIMIT 1")" "condizione uno|condizione due|267|paperclip_crea_task|prova del confine|$APPROVAZIONE"
	deve_fallire "crea-task: riusa la stessa approvazione" "$URL_CREA" "UPDATE verifica.issue_verifiche SET testo = '- ${LUNGO} condizione tre', approvazione_id = '$APPROVAZIONE' WHERE issue_id = '$ISSUE'"
	deve_fallire "crea-task: DELETE Verifica" "$URL_CREA" "DELETE FROM verifica.issue_verifiche WHERE issue_id = '$ISSUE'"
	deve_fallire "crea-task: cambia issue_id" "$URL_CREA" "UPDATE verifica.issue_verifiche SET issue_id = gen_random_uuid() WHERE issue_id = '$ISSUE'"
	deve_fallire "crea-task: UPDATE storico" "$URL_CREA" "UPDATE verifica.revisioni SET dopo = 'x' WHERE issue_id = '$ISSUE'"
	deve_fallire "crea-task: UPDATE stato del task" "$URL_CREA" "UPDATE issues SET status = 'done' WHERE id = '$ISSUE'"
	deve_fallire "crea-task: INSERT task" "$URL_CREA" "INSERT INTO issues (company_id, title) VALUES ('$COMPANY', 'x')"
	uguale "stato del confine" "$(q "$URL_APP" "SELECT bool_and(ok) FROM verifica.stato_confine(session_user)")" "t"
fi

echo "falliti: $FALLITI"
[ "$FALLITI" -eq 0 ]
