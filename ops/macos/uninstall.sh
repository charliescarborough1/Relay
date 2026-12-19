#!/usr/bin/env bash
set -euo pipefail

LABEL="${RELAY_LABEL:-com.relay.local}"
PLIST_PATH="${RELAY_PLIST_PATH:-$HOME/Library/LaunchAgents/$LABEL.plist}"
LOG_DIR="${RELAY_LOG_DIR:-$HOME/Library/Logs/Relay}"
APP_SUPPORT_DIR="${RELAY_DATA_DIR:-$HOME/Library/Application Support/Relay}"
DRY_RUN="${RELAY_DRY_RUN:-0}"

if [[ "$DRY_RUN" != "1" ]] && command -v launchctl >/dev/null 2>&1; then
  UID_NUM="$(id -u)"
  if launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then
    launchctl bootout "gui/$UID_NUM/$LABEL" || true
  fi
fi

if [[ -f "$PLIST_PATH" ]]; then
  rm -f "$PLIST_PATH"
  echo "Removed LaunchAgent plist: $PLIST_PATH"
fi

# Never remove user Application Support data (SQLite DB, backups, artifacts)
# or user Git repositories.
rm -f "$LOG_DIR/relay.stdout.log" "$LOG_DIR/relay.stderr.log" 2>/dev/null || true

echo "Uninstall complete. Preserved user data at: $APP_SUPPORT_DIR"
