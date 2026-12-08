#!/usr/bin/env bash
# AGE-5947: mette (o cambia) la password del login paperclip_crea_task. Si lancia da root sulla macchina del
# servizio crea-task, con una connessione da superuser presa dalle variabili libpq (PGHOST, PGPORT, PGUSER,
# PGDATABASE) e da ~/.pgpass o PGSERVICE: nessuna password negli argomenti.
#   ./password-crea-task.sh
# La password si scrive alla richiesta (non si vede) e la chiede due volte; senza terminale la legge da stdin.
# psql la trasforma in hash SCRAM prima di mandarla: nel DB e nei log del server finisce solo l'hash.
set -euo pipefail
if [ $# -gt 0 ]; then
	echo "❌ NON RIUSCITO: lo script non prende argomenti (la password non va mai sulla riga di comando)" >&2
	exit 2
fi
case "${PGPASSWORD:-}${DATABASE_URL:-}" in
	?*) echo "❌ NON RIUSCITO: togli PGPASSWORD/DATABASE_URL dall'ambiente, la connessione va presa da ~/.pgpass o PGSERVICE" >&2; exit 2 ;;
esac
psql -X -v ON_ERROR_STOP=1 -qc "SET password_encryption = 'scram-sha-256'" -c '\password paperclip_crea_task'
if [ "$(psql -X -qAt -c "SELECT ok FROM verifica.stato_confine(current_user) WHERE controllo LIKE 'crea-task ha una password%'")" = t ]; then
	echo "✅ FATTO: password di paperclip_crea_task impostata (solo hash SCRAM nel DB)"
else
	echo "❌ NON RIUSCITO: la password di paperclip_crea_task non risulta impostata" >&2
	exit 1
fi
