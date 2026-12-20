#!/bin/bash
# limit.sh — the one-liner you actually use.
#
#   ./limit.sh 60      -> set a daily limit of 60 minutes
#   ./limit.sh 1h      -> same, in hours
#   ./limit.sh status  -> show today's usage
#   ./limit.sh list    -> show the blocked-site file
#   ./limit.sh edit    -> edit the blocked-site file
#
# After installation the plain `limit` command works from any terminal.
# The first run installs the watchdog (asks for your password once).

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ $# -eq 0 ]; then
  echo "usage: ./limit.sh <minutes|1h|30m|status|list|edit>"
  exit 2
fi

if ! command -v limi >/dev/null 2>&1 || [ ! -f /usr/local/lib/limi/limi.py ]; then
  echo "▸ limi is not installed yet — installing (sudo password required)..."
  "$HERE/install.sh"
  echo
fi

case "$1" in
  [0-9]*|*[0-9]h|*[0-9]m)
    limi set "$1"
    ;;
  *)
    limi "$@"
    ;;
esac
