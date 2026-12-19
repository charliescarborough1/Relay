#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="${RELAY_ROOT:-$(cd "$SCRIPT_DIR/../.." && pwd)}"

resolve_bin() {
  local name="$1"
  for dir in /opt/homebrew/bin /usr/local/bin /usr/bin /bin; do
    if [[ -x "$dir/$name" ]]; then
      printf '%s\n' "$dir/$name"
      return 0
    fi
  done
  return 1
}

NODE_BIN="${RELAY_NODE_BIN:-$(resolve_bin node || true)}"
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: node binary not found in /opt/homebrew/bin, /usr/local/bin, /usr/bin, or /bin" >&2
  exit 1
fi

TSX_BIN="$PROJECT_ROOT/node_modules/.bin/tsx"
if [[ -x "$TSX_BIN" ]]; then
  exec "$NODE_BIN" "$TSX_BIN" "$SCRIPT_DIR/preflight.ts"
fi

echo "node=$NODE_BIN"
for required in git tmux; do
  bin_path="$(resolve_bin "$required" || true)"
  if [[ -z "$bin_path" ]]; then
    echo "ERROR: required binary '$required' not found" >&2
    exit 1
  fi
  echo "$required=$bin_path"
done
