#!/usr/bin/env bash
# AGE-5947: controllo obbligatorio del rilascio. Dopo la migrazione e irrigidisci.sql, prima di riavviare l'app:
#   ./controlla-confine.sh
# Con la connessione dell'app (variabili libpq o ~/.pgpass, come l'app). Esce 0 solo se ogni riga di
# verifica.stato_confine(session_user) è vera; altrimenti il rilascio si ferma.
set -uo pipefail
if ! righe=$(psql -X -w -v ON_ERROR_STOP=1 -qAt -F ' | ' -c "SELECT ok, controllo, dettaglio FROM verifica.stato_confine(session_user)" 2>&1); then
	echo "❌ NON RIUSCITO: stato_confine non leggibile (irrigidisci.sql non lanciato?): $righe" >&2
	exit 1
fi
echo "$righe"
if [ -z "$righe" ] || grep -q '^f' <<<"$righe"; then
	echo "❌ NON RIUSCITO: il confine della Verifica non è chiuso, il rilascio non prosegue" >&2
	exit 1
fi
echo "✅ FATTO: confine della Verifica chiuso"
