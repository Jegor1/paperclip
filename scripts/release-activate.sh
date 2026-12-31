#!/usr/bin/env bash
# Attiva una versione npm di Paperclip già installata, svuotando prima i giri (AGE-8748).
# Uso: release-activate.sh [attiva|indietro]
#
# 1. controlli sul payload, nessuna modifica;
# 2. POST /api/instance/task-drain: il dispatch si ferma;
# 3. attesa che activeRuns e pendingWakes siano a zero (due letture di fila), entro DRAIN_TIMEOUT_S;
# 4. solo se il drenaggio è riuscito: install.json, stop, switch di `current`, start, health;
# 5. timeout, errore o interruzione prima dello stop: DELETE task-drain, nessuna attivazione (exit 3/4).
#    Stop fallito: install.json ripristinato, current invariato, DELETE task-drain (exit 5).
#    Il drain ha anche un TTL (DRAIN_TTL_S) come rete di sicurezza se lo script muore.
# Il drain è nello stato del processo: il riavvio lo azzera da solo.
# NON lanciarlo dentro un giro di agente (il giro conta come attivo e il drenaggio non finirebbe):
# usare `lavoro-lungo`.
set -euo pipefail
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
CLI=${PAPERCLIP_CLI_DIR:-/home/agenzia/.paperclip/cli}
API=${PAPERCLIP_API_BASE:-http://100.67.136.73:3100}
AUTH_FILE=${PAPERCLIP_AUTH_FILE:-/home/agenzia/.paperclip/auth.json}
SHIM=${PAPERCLIP_SHIM:-/home/agenzia/.local/bin/paperclipai}
SYSTEMCTL=${SYSTEMCTL:-systemctl}
UNIT=${PAPERCLIP_UNIT:-paperclipai}
DRAIN_TIMEOUT_S=${DRAIN_TIMEOUT_S:-1800}
DRAIN_POLL_S=${DRAIN_POLL_S:-10}
DRAIN_TTL_S=${DRAIN_TTL_S:-$((DRAIN_TIMEOUT_S + 600))}
HEALTH_TRIES=${HEALTH_TRIES:-240}
STAMP=${STAMP:-$(date -u +%Y%m%d)}
NUOVA=$CLI/installs/npm/${NUOVA_DIR:?impostare NUOVA_DIR (cartella in installs/npm)}
VECCHIA=$CLI/installs/npm/${VECCHIA_DIR:?impostare VECCHIA_DIR}
if [ "${1:-attiva}" = indietro ]; then DEST=$VECCHIA; else DEST=$NUOVA; fi

TOKEN=${PAPERCLIP_BOARD_TOKEN:-$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["credentials"][sys.argv[2]]["token"])' "$AUTH_FILE" "$API")}
api() { # metodo percorso [json]; stampa il corpo, fallisce se HTTP >= 400
  local data=(); [ -n "${3:-}" ] && data=(-H "Content-Type: application/json" -d "$3")
  printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -fsS --max-time 20 --config - -X "$1" "${data[@]}" "$API$2"
}
DRAIN_OURS=0
riapri() {
  [ "$DRAIN_OURS" = 1 ] || return 0
  if api DELETE /api/instance/task-drain >/dev/null; then echo "dispatch riaperto"; DRAIN_OURS=0
  else echo "ATTENZIONE: dispatch non riaperto, scade da solo col TTL ($DRAIN_TTL_S s)" >&2; fi
}
trap 'rc=$?; [ $rc -ne 0 ] && riapri; exit $rc' EXIT
trap 'echo "interrotto" >&2; exit 4' INT TERM

test -f "$DEST/node_modules/paperclipai/dist/index.js"
grep -q "managed install shim v1" "$SHIM"

echo "drain start $(date -u +%T) (limite ${DRAIN_TIMEOUT_S}s)"
api POST /api/instance/task-drain "{\"ttlMs\":$((DRAIN_TTL_S * 1000))}" >/dev/null || { echo "drain non avviato (già attivo o errore API): nessuna attivazione" >&2; exit 3; }
DRAIN_OURS=1
t0=$SECONDS; ok=0
while :; do
  st=$(api GET /api/instance/task-drain) || { echo "errore leggendo lo stato del drain: abort" >&2; exit 3; }
  if echo "$st" | python3 -c 'import json,sys;j=json.load(sys.stdin);sys.exit(0 if j["draining"] and j["activeRuns"]==0 and j["pendingWakes"]==0 else 1)'; then
    ok=$((ok + 1)); [ "$ok" -ge 2 ] && break
  else
    ok=0; echo "attendo: $(echo "$st" | python3 -c 'import json,sys;j=json.load(sys.stdin);print("draining=%s activeRuns=%s pendingWakes=%s"%(j["draining"],j["activeRuns"],j["pendingWakes"]))')"
  fi
  if [ $((SECONDS - t0)) -ge "$DRAIN_TIMEOUT_S" ]; then echo "TIMEOUT drenaggio dopo ${DRAIN_TIMEOUT_S}s: nessuna attivazione" >&2; exit 3; fi
  sleep "$DRAIN_POLL_S"
done
echo "drenaggio riuscito dopo $((SECONDS - t0))s"

[ -f "$CLI/install.json.prima-$STAMP" ] || cp -p "$CLI/install.json" "$CLI/install.json.prima-$STAMP"
PRE_RUN=$CLI/install.json.pre-run.$$
cp -p "$CLI/install.json" "$PRE_RUN"
cp -p "$SHIM" "$SHIM.prima-$STAMP" 2>/dev/null || true
python3 - "$CLI/install.json" "$DEST" <<'PY'
import json, sys, datetime, os
f, dest = sys.argv[1], sys.argv[2]
j = json.load(open(f))
cur = {k: j[k] for k in ("source", "version", "channel", "payloadPath", "installedAt") if k in j}
if cur.get("payloadPath") != dest:
    prev = [cur] + [p for p in j.get("previous", []) if p.get("payloadPath") != dest]
    j.update(source="npm", version=os.path.basename(dest), channel="latest", payloadPath=dest,
             installedAt=datetime.datetime.utcnow().isoformat(timespec="milliseconds") + "Z", previous=prev[:3])
    tmp = f + ".tmp"; json.dump(j, open(tmp, "w"), indent=2); os.chmod(tmp, 0o600); os.replace(tmp, f)
print("install.json ->", j["version"])
PY
ln -sfn "installs/npm/$(basename "$DEST")" "$CLI/.current-nuovo"
echo "stop $(date -u +%T)"
if ! "$SYSTEMCTL" --user stop "$UNIT"; then
  # Stop fallito: il servizio resta su; si annulla la preparazione e il trap riapre il dispatch.
  echo "stop fallito: install.json ripristinato, current invariato, nessuna attivazione" >&2
  cp -p "$PRE_RUN" "$CLI/install.json"; rm -f "$CLI/.current-nuovo" "$PRE_RUN"
  exit 5
fi
# Da qui il servizio è fermo: il drain è morto col processo, non c'è più nulla da riaprire.
DRAIN_OURS=0
rm -f "$PRE_RUN"
mv -T "$CLI/.current-nuovo" "$CLI/current"
readlink "$CLI/current"
grep -q "managed install shim v1" "$SHIM" && echo "shim intatto"
echo "start $(date -u +%T)"; "$SYSTEMCTL" --user start "$UNIT"
for i in $(seq 1 "$HEALTH_TRIES"); do
  if c=$(curl -fsS --max-time 5 "$API/api/health" 2>/dev/null); then echo "$c" | python3 -c 'import json,sys;j=json.load(sys.stdin);print("health",j.get("status"),j.get("version"),j.get("commit"))'; echo ATTIVO_OK; exit 0; fi
  sleep "${HEALTH_POLL_S:-10}"
done
echo "health non risponde dopo $((HEALTH_TRIES * ${HEALTH_POLL_S:-10}))s" >&2; "$SYSTEMCTL" --user status "$UNIT" --no-pager | head -15; exit 1
