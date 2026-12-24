#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -ne 2 ]; then
  echo "Usage: $0 INSTALL_ROOT BACKUP_DIR" >&2
  exit 2
fi
install_root=$1
backup_dir=$2
here=$(cd "$(dirname "$0")" && pwd)
target="$install_root/node_modules/@paperclipai/server/dist/services/recovery/service.js"
package="$install_root/node_modules/@paperclipai/server/package.json"
pre=6b20574a0fc838dbb24f7d71b7ca0d5d7e55b2a5ece5df27aba1baa7506ee836
post=67c37652ca8cca4c1ebc1711984cc04b4a8a1893de6674b33c6f06be2035f628
actual=$(sha256sum "$target" | cut -d' ' -f1)
[ "$(jq -r .version "$package")" = '2026.1023.0' ] || { echo 'Wrong package version' >&2; exit 1; }
[ "$(sha256sum "$here/reconciler.patch" | cut -d' ' -f1)" = '8b51e31fab5713d1314bfca45d5e26d8700208d69cda05087e72bac09bf8a8f2' ] || { echo 'Patch checksum mismatch' >&2; exit 1; }
[ "$actual" = "$pre" ] || { echo "Installed preimage mismatch: $actual" >&2; exit 1; }
mkdir -p "$backup_dir"
backup="$backup_dir/service.js.before-age-8086"
if [ -e "$backup" ]; then
  [ "$(sha256sum "$backup" | cut -d' ' -f1)" = "$pre" ] || { echo 'Backup mismatch' >&2; exit 1; }
else
  cp -p "$target" "$backup"
fi
tmp=$(mktemp "${target}.age-8086.XXXXXX")
trap 'rm -f "$tmp"' EXIT
patch --silent --output="$tmp" "$target" "$here/reconciler.patch"
[ "$(sha256sum "$tmp" | cut -d' ' -f1)" = "$post" ] || { echo 'Patched file checksum mismatch' >&2; exit 1; }
mv -f "$tmp" "$target"
[ "$(sha256sum "$target" | cut -d' ' -f1)" = "$post" ]
echo "Installed AGE-8086: $post; rollback backup: $backup"
