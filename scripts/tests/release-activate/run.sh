#!/usr/bin/env bash
# Prova AGE-8748/AGE-8753 (da lanciare su agenzia-build): 5 scenari con API finta e systemctl finto.
# Esce con codice != 0 se uno scenario non dà exit code, chiamate, `current` e install.json attesi.
set -u
S=$(cd "$(dirname "$0")" && pwd)
D=$(mktemp -d /home/agenzia/polmone/prova8748.XXXX)
mp=
trap '[ -n "$mp" ] && kill "$mp" 2>/dev/null; cd /; rm -rf "$D"' EXIT
cd "$D"
# systemctl finto: registra la chiamata; con FAIL_STOP=1 lo stop fallisce
printf '#!/bin/sh\necho "systemctl $*" >> "$LOGF"\n[ "${FAIL_STOP:-0}" = 1 ] && [ "$2" = stop ] && exit 1\nexit 0\n' > fakesc; chmod +x fakesc
printf '# managed install shim v1\n' > "$D/shim"

FALLITI=0
ko() { echo "KO [$mode] $*"; err=$((err + 1)); }

# mode | exit atteso | chiamate attese (separate da ;) | current atteso | versione install.json attesa
SCENARI=(
  "ok|0|POST drain;systemctl --user stop paperclipai;systemctl --user start paperclipai|installs/npm/n|n"
  "timeout|3|POST drain;DELETE drain|nessuno|v"
  "getfail|3|POST drain;DELETE drain|nessuno|v"
  "postfail|3||nessuno|v"
  "stopfail|5|POST drain;systemctl --user stop paperclipai;DELETE drain|nessuno|v"
)

port=18700
for sc in "${SCENARI[@]}"; do
  IFS='|' read -r mode exp_rc exp_calls exp_cur exp_ver <<< "$sc"
  err=0
  port=$((port + 1)); export LOGF=$D/$mode.log; : > "$LOGF"
  C=$D/cli-$mode
  mkdir -p "$C/installs/npm/n/node_modules/paperclipai/dist" "$C/installs/npm/v"
  touch "$C/installs/npm/n/node_modules/paperclipai/dist/index.js"
  echo '{"version":"v","payloadPath":"x"}' > "$C/install.json"
  api_mode=$mode; fail_stop=0
  [ "$mode" = stopfail ] && { api_mode=ok; fail_stop=1; }
  python3 "$S/mock-api.py" "$api_mode" "$port" "$LOGF" & mp=$!
  for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$port/api/health" && break; sleep 0.1; done
  FAIL_STOP=$fail_stop PAPERCLIP_BOARD_TOKEN=t PAPERCLIP_API_BASE=http://127.0.0.1:$port PAPERCLIP_CLI_DIR=$C \
    PAPERCLIP_SHIM=$D/shim SYSTEMCTL=$D/fakesc NUOVA_DIR=n VECCHIA_DIR=v DRAIN_TIMEOUT_S=8 DRAIN_POLL_S=1 \
    HEALTH_POLL_S=1 HEALTH_TRIES=5 bash "$S/../../release-activate.sh" > "$D/$mode.out" 2>&1
  rc=$?
  kill "$mp" 2>/dev/null; wait "$mp" 2>/dev/null; mp=

  calls=$(paste -sd';' "$LOGF")
  cur=$(readlink "$C/current" 2>/dev/null || echo nessuno)
  ver=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$C/install.json")
  [ "$rc" = "$exp_rc" ] || ko "exit=$rc, atteso $exp_rc"
  [ "$calls" = "$exp_calls" ] || ko "chiamate='$calls', attese '$exp_calls'"
  [ "$cur" = "$exp_cur" ] || ko "current=$cur, atteso $exp_cur"
  [ "$ver" = "$exp_ver" ] || ko "install.json version=$ver, attesa $exp_ver"
  [ -e "$C/.current-nuovo" ] && ko ".current-nuovo rimasto"
  compgen -G "$C/install.json.pre-run.*" >/dev/null && ko "install.json.pre-run rimasto"
  if [ "$err" -eq 0 ]; then echo "OK [$mode] exit=$rc chiamate='$calls' current=$cur version=$ver"
  else echo "--- output $mode:"; tail -8 "$D/$mode.out"; FALLITI=$((FALLITI + err)); fi
done

if [ "$FALLITI" -ne 0 ]; then echo "FALLITO: $FALLITI asserzioni"; exit 1; fi
echo "TUTTI GLI SCENARI OK"
