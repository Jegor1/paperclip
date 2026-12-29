#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -ne 2 ]; then
  echo "Usage: $0 INSTALL_ROOT BACKUP_DIR" >&2
  exit 2
fi
install_root=$1
backup_dir=$2
target="$install_root/node_modules/@paperclipai/server/dist/services/recovery/service.js"
backup="$backup_dir/service.js.before-age-8086"
pre=6b20574a0fc838dbb24f7d71b7ca0d5d7e55b2a5ece5df27aba1baa7506ee836
post=67c37652ca8cca4c1ebc1711984cc04b4a8a1893de6674b33c6f06be2035f628
[ "$(sha256sum "$target" | cut -d' ' -f1)" = "$post" ] || { echo 'Installed candidate mismatch' >&2; exit 1; }
[ "$(sha256sum "$backup" | cut -d' ' -f1)" = "$pre" ] || { echo 'Rollback backup mismatch' >&2; exit 1; }
tmp=$(mktemp "${target}.age-8086-rollback.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cp -p "$backup" "$tmp"
mv -f "$tmp" "$target"
[ "$(sha256sum "$target" | cut -d' ' -f1)" = "$pre" ]
echo "Rolled back AGE-8086: $pre"
