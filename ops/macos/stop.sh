#!/usr/bin/env bash
set -euo pipefail

LABEL="${RELAY_LABEL:-com.relay.local}"
PLIST_PATH="${RELAY_PLIST_PATH:-$HOME/Library/LaunchAgents/$LABEL.plist}"
UID_NUM="$(id -u)"

if launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then
  launchctl bootout "gui/$UID_NUM/$LABEL"
  echo "Stopped $LABEL"
elif [[ -f "$PLIST_PATH" ]]; then
  launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
  echo "$LABEL is not running"
else
  echo "$LABEL is not installed"
fi
