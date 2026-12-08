#!/usr/bin/env bash
# Prova AGE-8748 (da lanciare su agenzia-build): 4 scenari con API finta e systemctl finto
S=$(cd "$(dirname "$0")" && pwd)
D=$(mktemp -d /home/agenzia/polmone/prova8748.XXXX); cd "$D"
printf '#!/bin/sh\necho "systemctl $*" >> "$LOGF"\n' > fakesc; chmod +x fakesc
port=18700
for mode in ok timeout getfail postfail; do
  port=$((port+1)); export LOGF=$D/$mode.log; : > $LOGF
  C=$D/cli-$mode; mkdir -p $C/installs/npm/n/node_modules/paperclipai/dist $C/installs/npm/v; touch $C/installs/npm/n/node_modules/paperclipai/dist/index.js
  echo '{"version":"v","payloadPath":"x"}' > $C/install.json
  printf '# managed install shim v1\n' > $D/shim
  python3 $S/mock-api.py $mode $port $LOGF & mp=$!; sleep 1
  PAPERCLIP_BOARD_TOKEN=t PAPERCLIP_API_BASE=http://127.0.0.1:$port PAPERCLIP_CLI_DIR=$C PAPERCLIP_SHIM=$D/shim SYSTEMCTL=$D/fakesc \
   NUOVA_DIR=n VECCHIA_DIR=v DRAIN_TIMEOUT_S=8 DRAIN_POLL_S=1 HEALTH_POLL_S=1 HEALTH_TRIES=5 bash $S/../../release-activate.sh > $D/$mode.out 2>&1; echo "== $mode exit=$?"
  tail -4 $D/$mode.out; echo "-- chiamate:"; cat $LOGF; echo "-- current: $(readlink $C/current 2>/dev/null || echo nessuno)"
  kill $mp
done
cd /; rm -rf "$D"
