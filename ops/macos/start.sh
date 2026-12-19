#!/usr/bin/env bash
set -euo pipefail

LABEL="${RELAY_LABEL:-com.relay.local}"
PLIST_PATH="${RELAY_PLIST_PATH:-$HOME/Library/LaunchAgents/$LABEL.plist}"
HOST="${RELAY_HOST:-127.0.0.1}"
UID_NUM="$(id -u)"

if [[ "$HOST" != "127.0.0.1" && "$HOST" != "::1" && "$HOST" != "localhost" ]]; then
  echo "ERROR: Refusing non-loopback RELAY_HOST '$HOST'" >&2
  exit 1
fi

if [[ ! -f "$PLIST_PATH" ]]; then
  echo "ERROR: LaunchAgent plist not found at $PLIST_PATH" >&2
  exit 1
fi

plutil -lint "$PLIST_PATH" >/dev/null

if launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/$UID_NUM/$LABEL"
else
  launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH"
fi

echo "Started $LABEL from $PLIST_PATH (loopback $HOST)"
