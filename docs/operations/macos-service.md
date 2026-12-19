# Relay macOS Service Operations

This guide covers running Relay as a per-user `launchd` service bound to loopback (`127.0.0.1`) on macOS, plus diagnostics, sleep/logout/restart behavior, rollback, and uninstall.

## 1. Preflight checks

Run the preflight check before installing or starting the service:

```sh
./ops/macos/preflight.sh
```

Preflight verifies without relying on login shell startup files (`~/.zshrc`, `~/.bash_profile`):
- Explicit absolute paths for required binaries (`node`, `git`, `tmux`) and optional provider CLIs (`codex`, `claude`, `ollama`).
- Executable permissions on `node_modules/node-pty/prebuilds/<platform>-<arch>/spawn-helper` (if missing, run `chmod u+x node_modules/node-pty/prebuilds/darwin-x64/spawn-helper`).
- Loopback-only binding (`127.0.0.1`). Non-loopback hosts are rejected.
- Writable Application Support directory (`~/Library/Application Support/Relay`, mode `0700`).

> **Note on interactive pairing vs background LaunchAgent:** `apps/server/src/bootstrap/main.ts` currently requires an interactive TTY to print the one-time pairing code privately. Running under `launchd` redirects stdout/stderr to bounded log files (`~/Library/Logs/Relay/relay.stdout.log` and `relay.stderr.log`); use `npm start` in an interactive terminal until non-TTY pairing/LaunchAgent mode is explicitly enabled.

## 2. Installing and managing the LaunchAgent

1. Build the production bundle:
   ```sh
   npm ci --no-audit --no-fund --offline
   npm run build
   ```
2. Generate the per-user plist from `ops/macos/com.relay.local.plist.template` using `generateLaunchAgentPlist` in `ops/macos/launchagent.ts`, validate with `plutil -lint`, and write it to `~/Library/LaunchAgents/com.relay.local.plist`.
3. Start or restart the service:
   ```sh
   ./ops/macos/start.sh
   ```
4. Stop the service:
   ```sh
   ./ops/macos/stop.sh
   ```

## 3. Sleep, logout, service restart, and Mac reboot behavior

- **Service restart (`stop.sh` / `start.sh` or `launchctl kickstart -k`):**
  - Detaches active browser/WebSocket PTY clients only; private `tmux` servers and their pane processes survive.
  - On startup, Relay reconciles `sessions` in SQLite against the private `0700` tmux sockets and reconnects to surviving sessions.
- **macOS sleep:**
  - The service is unavailable while the Mac sleeps; background `launchd` timers and active network requests pause until wake.
- **User logout:**
  - `com.relay.local` is a **per-user** LaunchAgent (`gui/<uid>`), so it stops on logout and relaunches on next user login (`RunAtLoad = true`). It is not available before login.
- **Mac reboot / power loss:**
  - Live processes and private `tmux` servers do not survive a host reboot.
  - On startup after reboot, Relay reconciles `sessions` and `runs`: missing tmux sockets/panes are marked **`interrupted`** (never auto-restarted or falsely marked `succeeded`), saved project layouts and history are restored, and interrupted writes require explicit user confirmation/resume.

## 4. Diagnostics

Collect a secret-free local status report (SQLite integrity via `PRAGMA quick_check`, file mode, private tmux socket count, worktrees count, and loopback `/api/v1/health` reachability):

```sh
./node_modules/.bin/tsx -e 'import { collectDiagnostics } from "./ops/macos/diagnostics.ts"; console.log(JSON.stringify(await collectDiagnostics({ healthUrl: "http://127.0.0.1:4173/api/v1/health" }), null, 2));'
```

Diagnostics never print pairing codes, session tokens, cookies, or provider credentials.

## 5. Rollback

1. Pause scheduling in the UI and detach active terminal clients.
2. Preserve active Git worktrees and create a consistent SQLite snapshot before upgrading or rolling back.
3. Stop the service: `./ops/macos/stop.sh`.
4. Restore the previous verified build checkout and matching data snapshot into `~/Library/Application Support/Relay` (retaining the previous data directory as a backup copy).
5. Run `./ops/macos/preflight.sh`, verify counts/integrity with `collectDiagnostics`, and start with `./ops/macos/start.sh`.

## 6. Uninstall (preserves user data)

```sh
./ops/macos/uninstall.sh
```

`uninstall.sh` unloads `com.relay.local`, removes `~/Library/LaunchAgents/com.relay.local.plist` and service logs, and **leaves `~/Library/Application Support/Relay` (SQLite database, backups, artifacts) and all user Git repositories untouched**.
