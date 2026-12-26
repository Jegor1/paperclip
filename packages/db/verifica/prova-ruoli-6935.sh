#!/usr/bin/env bash
# Solo sul fixture prova-fixture-6935.sql in un DB isolato. Nessuna password negli argomenti.
set -euo pipefail
: "${PGHOST:?PGHOST richiesto}"
: "${PGPORT:?PGPORT richiesto}"
: "${PGDATABASE:?PGDATABASE richiesto}"
unset PGPASSWORD DATABASE_URL

app() { psql -X -w -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -U paperclip_app "$@"; }
crea() { psql -X -w -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -U paperclip_crea_task "$@"; }
rifiutata() {
  local etichetta="$1" risultato
  shift
  if risultato=$(app -c "$*" 2>&1); then
    echo "KO $etichetta: scrittura riuscita" >&2
    return 1
  fi
  if [[ "$risultato" != *42501* ]]; then
    echo "KO $etichetta: SQLSTATE diverso da 42501" >&2
    return 1
  fi
  echo "OK $etichetta: permission denied (42501)"
}

issue_id=$(app -qAt -c "INSERT INTO public.issues (id, company_id, title, description, status) VALUES (gen_random_uuid(), '00000000-0000-4000-8000-000000000001', 'Nuova prova AGE-6935', 'Fixture', 'todo') RETURNING id")
rifiutata 'app INSERT' "INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$issue_id', '00000000-0000-4000-8000-000000000001', '- prova', 'crea-task')"
rifiutata 'app UPDATE' "UPDATE verifica.issue_verifiche SET testo = '- modifica vietata' WHERE issue_id = '00000000-0000-4000-8000-000000006935'"
crea -q -c "INSERT INTO verifica.issue_verifiche (issue_id, company_id, testo, origine) VALUES ('$issue_id', '00000000-0000-4000-8000-000000000001', '- prova autorizzata', 'crea-task')"
crea -q -c "UPDATE verifica.issue_verifiche SET testo = '- modifica autorizzata', origine = 'modifica-approvata' WHERE issue_id = '$issue_id'"
esito=$(app -qAt -c "SELECT versione || ' ' || scritta_da_db || ' ' || aggiornata_da_db FROM verifica.issue_verifiche WHERE issue_id = '$issue_id'")
[[ "$esito" == '2 paperclip_crea_task paperclip_crea_task' ]] || { echo 'KO scrittura dedicata: versione o identità DB inattesa' >&2; exit 1; }
echo 'OK servizio INSERT/UPDATE: versione 2, identità DB paperclip_crea_task'
