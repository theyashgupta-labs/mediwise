#!/bin/sh

set -eu

fail() { echo "error: $1" >&2; exit 1; }

web=${1:-}
[ -d "$web" ] || fail "Missing synced web directory."

headers="$(dirname "$0")/../../web/public/_headers"
hosts=$(awk -v RS=';' '
  {
    for (i = 1; i <= NF && $i != "connect-src"; i++) {}
    for (i++; i <= NF; i++) {
      if (!sub(/^https:\/\//, "", $i)) continue
      sub(/[\/:].*/, "", $i)
      if ($i !~ /(^|\.)cashfree\.com$/) print $i
    }
  }
' 2>/dev/null < "$headers") || fail "Cannot read $headers."

if [ -z "$hosts" ]; then
  echo "error: Cannot read production hosts from connect-src in $headers." >&2
  exit 1
fi

assets() {
  find "$web" -type f \( -name '*.js' -o -name '*.html' \) -size +0c "$@"
}

files=$(assets -print) || fail "Cannot list web assets."
[ -n "$files" ] || fail "No synced web assets."

set -f
for host in $hosts; do
  matches=$(assets -exec sh -c '
    grep -Fil -e "$0" "$@" || [ "$?" -eq 1 ]
  ' "$host" {} +) || fail "Cannot scan web assets."
  if [ -n "$matches" ]; then
    echo "error: Found production host $host. Please sync again with the dev values." >&2
    exit 1
  fi
done
exit 0
