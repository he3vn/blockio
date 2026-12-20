#!/bin/bash
# limi installer — sets up the watchdog, DNS interception and browser policies.
# Usage:  ./install.sh          (install)
#         sudo limi uninstall   (remove everything)

set -euo pipefail

LIB_DIR=/usr/local/lib/limi
BIN=/usr/local/bin/limi
LABEL=com.limi.agent
PLIST=/Library/LaunchDaemons/${LABEL}.plist
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/limi.py"

say() { printf '\033[1;36m▸\033[0m %s\n' "$*"; }
ok()  { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
err() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; }

if [ "$(id -u)" -ne 0 ]; then
  say "limi needs admin rights — asking for sudo"
  exec sudo "$0" "$@"
fi

# --- python ---------------------------------------------------------------
PY=""
for cand in /Library/Frameworks/Python.framework/Versions/*/bin/python3 \
            /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  if [ -x "$cand" ]; then PY="$cand"; break; fi
done
if [ -z "$PY" ]; then
  err "python3 not found. Install it with: brew install python"
  exit 1
fi
say "using $PY ($("$PY" -V 2>&1))"

# --- the invoking (non-root) user's home ----------------------------------
REAL_USER="${SUDO_USER:-$(stat -f '%Su' /dev/console)}"
REAL_HOME="$("$PY" -c "import pwd,sys; print(pwd.getpwnam(sys.argv[1]).pw_dir)" "$REAL_USER" 2>/dev/null || echo "/Users/$REAL_USER")"
[ -d "$REAL_HOME" ] || REAL_HOME="/Users/$REAL_USER"
CONFIG_PATH="${REAL_HOME}/.config/limi/config.json"

say "config file: $CONFIG_PATH"

# --- install files --------------------------------------------------------
mkdir -p "$LIB_DIR" /usr/local/bin
install -m 0755 "$SRC" "$LIB_DIR/limi.py"
ok "installed $LIB_DIR/limi.py"

cat > "$BIN" <<EOF
#!/bin/bash
# limi CLI — the watchdog daemon runs separately as root.
exec "$PY" "$LIB_DIR/limi.py" "\$@"
EOF
chmod 0755 "$BIN"
ok "installed $BIN"

# the short command:  limit 60
cat > /usr/local/bin/limit <<EOF
#!/bin/bash
# limit 60   -> 60 minutes a day
# limit      -> status
# limit list -> show the blocked-site file
exec "$BIN" "\$@"
EOF
chmod 0755 /usr/local/bin/limit
ok "installed /usr/local/bin/limit"

# --- default user config + blocked-site list ------------------------------
mkdir -p "$(dirname "$CONFIG_PATH")"
if [ ! -f "$CONFIG_PATH" ]; then
  "$PY" - "$CONFIG_PATH" <<'PYEOF'
import json, sys, pathlib
sys.path.insert(0, "/usr/local/lib/limi")
import limi
cfg = limi.default_config()
pathlib.Path(sys.argv[1]).write_text(json.dumps(
    {k: cfg[k] for k in ("budget_minutes", "paused", "force_locked")}, indent=2) + "\n")
PYEOF
  chmod 0644 "$CONFIG_PATH"
  ok "wrote default config"
fi

if [ ! -f "$(dirname "$CONFIG_PATH")/blocked.txt" ]; then
  "$PY" - "$(dirname "$CONFIG_PATH")/blocked.txt" <<'PYEOF'
import sys, pathlib
sys.path.insert(0, "/usr/local/lib/limi")
import limi
limi.BLOCKED_FILE = pathlib.Path(sys.argv[1])
lists = {"always": list(limi.DEFAULT_ALWAYS_BLOCK),
         "limited": [d for d in limi.DEFAULT_LIMITED if d not in limi.DEFAULT_ALLOW],
         "allow": list(limi.DEFAULT_ALLOW)}
limi.write_blocked_lists(lists)
PYEOF
  chmod 0644 "$(dirname "$CONFIG_PATH")/blocked.txt"
  ok "wrote blocked-site list"
fi

# --- install metadata -----------------------------------------------------
cat > "$LIB_DIR/install.json" <<EOF
{
  "config_path": "$CONFIG_PATH",
  "user": "$REAL_USER",
  "home": "$REAL_HOME",
  "python": "$PY",
  "installed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
chmod 0644 "$LIB_DIR/install.json"

# --- launch daemon --------------------------------------------------------
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PY</string>
    <string>$LIB_DIR/limi.py</string>
    <string>daemon</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LIB_DIR/limi.out.log</string>
  <key>StandardErrorPath</key><string>$LIB_DIR/limi.err.log</string>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
EOF
chmod 0644 "$PLIST"
ok "wrote $PLIST"

launchctl bootout "system/$LABEL" 2>/dev/null || true
launchctl bootstrap system "$PLIST"
launchctl enable "system/$LABEL" 2>/dev/null || true
ok "launchd agent loaded"

sleep 2
if pgrep -f "limi.py daemon" >/dev/null 2>&1; then
  ok "watchdog is running"
else
  err "watchdog did not start — check $LIB_DIR/limi.err.log"
fi

# --- DNS ------------------------------------------------------------------
say "restoring your normal system DNS (limi uses scoped resolvers, no hijack)"
"$PY" - <<'PYEOF'
import sys
sys.path.insert(0, "/usr/local/lib/limi")
import limi
limi.restore_dns()
limi.backup_dns()
print("   your DNS servers are back to normal")
PYEOF
ok "system DNS restored"

# --- browser DoH lockdown -------------------------------------------------
say "turning off browser 'secure DNS' so browsers cannot bypass the resolver"
"$PY" - <<'PYEOF'
import sys
sys.path.insert(0, "/usr/local/lib/limi")
import limi
for note in limi.install_browser_policies():
    print("   ", note)
PYEOF

say "flushing DNS cache"
"$PY" -c "import sys; sys.path.insert(0,'/usr/local/lib/limi'); import limi; limi.flush_dns_cache()"

cat <<EOF

$(ok "limi is live")

  Set your daily limit:     limit 60             # <- the only command you need
  Check usage:              limit
  See the blocked list:     limit list
  Edit that file by hand:   limit edit
  Block a site 24/7:        limit always news.site.com
  Pause / resume:           limit pause | limit resume
  Remove everything:        sudo limi uninstall

  The budget resets automatically at midnight.
EOF
