#!/bin/sh
# Rebuild the original Windows installer on macOS without re-signing it.
set -eu
cd "$(dirname "$0")"
file='Alisa-Studio-2.2.3-windows-x86_64-setup.exe'
set -- parts/"$file".[0-9][0-9][0-9]
if [ "$#" -ne 17 ]; then
  echo 'Expected all 17 installer parts. Check the branch checkout.' >&2
  exit 1
fi
tmp=$(mktemp "./$file.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat "$@" > "$tmp"
expected=$(awk 'NR==1 {print $1}' SHA256SUMS.txt)
actual=$(shasum -a 256 "$tmp" | awk '{print $1}')
if [ "$expected" != "$actual" ]; then
  echo 'Installer checksum mismatch. No output written.' >&2
  exit 1
fi
if [ -e "$file" ]; then
  cmp "$tmp" "$file" || exit 1
else
  mv "$tmp" "$file"
fi
echo "Verified $PWD/$file"
