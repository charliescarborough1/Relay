# Relay

Relay is a local-first workspace for running software projects with AI coding agents. It keeps projects, tasks, plans, and approvals in one web UI, runs agent CLIs side by side in persistent terminals, and serves the UI only on your own machine (`127.0.0.1`).

It is a Fastify + SQLite server with a React + Vite frontend, using Git worktrees to keep agent edits away from your checkout.

> **Status:** early and experimental. Built and tested on Intel macOS. Apple Silicon, live managed runs against Codex and Claude, and login-time startup with `launchd` have not been verified.

## Features

**Projects and tasks**

- Scan local folders or add projects by hand, relink moved folders without losing history, and delete a project from Relay without touching its files.
- Set a trust level per project: metadata only, read-only, or isolated worktree.
- Reorder projects in the sidebar by dragging.

**Agents, plans, and review**

- Draft a plan from an objective, edit its steps, roles, and prerequisites, then approve it before anything runs.
- A delegation advisor suggests single-agent or parallel execution.
- A durable job queue with concurrency limits, one-time Grant/Deny decisions, diff review, mid-run takeover, and bounded rework.

**Terminals**

- 1-, 2-, or 4-pane grid running Claude Code, Codex, Antigravity (`agy`), or Ollama.
- Sessions live in private `tmux` servers, so they survive page reloads and service restarts.
- Switch a pane's working folder and see which folders have active agents.

**Workspace tools**

- A usage meter showing tokens, cost, and context-window use per provider (`Alt+U`).
- A text bucket for saving snippets and dragging them into prompts.

**Automation**

- A `relay` CLI and an MCP server, so other AI clients can read and drive the workspace.

## How your work is protected

- **Worktree isolation:** isolated projects run each agent in its own Git worktree on a `relay/<id>` branch, leaving uncommitted edits in your checkout alone. Folders without Git allow one writer at a time.
- **Worktrees are not a sandbox:** agents run with your user's permissions.
- **Local access only:** the server refuses non-loopback hosts, and the browser pairs with a one-time code plus cookie and CSRF checks.
- **Human approval:** MCP clients cannot approve plans, start runs, resolve decisions, or review tasks unless you pass `--mcp-allow-approvals`.

## Providers

| Provider | Managed runs | Approval | Interrupt | Resume | Steer | Interactive terminal |
| --- | --- | --- | --- | --- | --- | --- |
| `codex` | `codex app-server` | Yes | Yes | Yes | Yes | Yes |
| `claude` | headless `stream-json` | Yes | Yes | Configurable | No | Yes |
| `ollama` | local, text only | No | Yes | No | No | Yes |
| `agy` | No | No | No | No | No | Yes |
| `fake` | deterministic, for tests | Yes | Yes | Yes | Yes | No |

Managed Ollama calls only go to `127.0.0.1:11434`. Interactive Ollama terminals respect `OLLAMA_HOST`, so they can use a model server elsewhere on your network.

## Requirements

- macOS
- Node.js `>=24.14 <25` (see `.nvmrc`) and npm
- Git and tmux
- Google Chrome, for the browser tests
- Any of the provider CLIs you want to use: `claude`, `codex`, `agy`, `ollama`

## Quick start

```sh
git clone https://github.com/charliescarborough1/Relay.git
cd Relay
npm ci
```

`node-pty` sometimes installs its helper without execute permission. If terminals fail with `posix_spawnp failed`, fix it (use `darwin-arm64` on Apple Silicon):

```sh
chmod u+x node_modules/node-pty/prebuilds/darwin-x64/spawn-helper
```

Build and start:

```sh
npm run build
npm start            # saved to ~/Library/Application Support/Relay
npm run start:temp   # or: a throwaway in-memory workspace
```

Open the printed `http://127.0.0.1:<port>` address and enter the pairing code from your terminal. It works once and expires after five minutes. Press `Enter` for a new one, or `Ctrl+C` to stop.

To look around with sample data, add `/?demo=1` to the address.

## CLI and MCP

After building, run the CLI directly, or run `npm link` once to get a `relay` command:

```sh
node dist/apps/server/src/bootstrap/cli.js help
```

| Command | What it does |
| --- | --- |
| `relay start` | Start in the foreground and print a browser pairing code |
| `relay daemon` | Start without a terminal, for MCP use. It prints no pairing code, so use `start` for the web UI |
| `relay mcp` | Run the stdio MCP bridge for desktop AI clients |
| `relay status` | Show the running server and a client config snippet |

Example MCP client configuration (after `npm link`):

```json
{
  "mcpServers": {
    "relay": {
      "command": "relay",
      "args": ["mcp", "--auto-start"]
    }
  }
}
```

## Development

| Command | What it does |
| --- | --- |
| `npm run dev` | Vite dev server for the frontend (demo mode only) |
| `npm run build` | Type-check, build the web app and server, copy migrations |
| `npm run typecheck` | Type-check the whole workspace |
| `npm test` | Unit, integration, and browser tests (build first) |
| `RELAY_RUN_MAC_PTY=1 npx vitest run --maxWorkers=2` | The same, plus real tmux/PTY tests |
| `npm run test:browser` | Chrome smoke test with a disposable profile (build first) |
| `npm run fixtures -- 100` | Generate synthetic data |

```text
apps/server     Fastify API, SQLite store, scheduler, planner, terminals, providers, MCP
apps/web        React UI
packages/       Shared schemas and the typed HTTP client
ops/macos       Preflight, LaunchAgent template, start/stop/uninstall
scripts/        Backup, restore, browser smoke test, fixtures
tests/          Integration, end-to-end, and release tests
docs/           Design decisions, operations guides, release notes
```

## Backups

```sh
npx tsx scripts/maintenance/backup.ts --keep 7
npx tsx scripts/maintenance/restore.ts --bundle <bundle-dir> --into <empty-dir>
```

Restore only writes into an empty directory.

## Documentation

- [Architecture decisions](docs/decisions/00.md) and [terminal notes](docs/decisions/pty.md)
- [Interactive CLI setup](docs/operations/interactive-clis.md)
- [macOS service operations](docs/operations/macos-service.md). The LaunchAgent template does not yet pass `--daemon`, so day to day use `npm start`.
- [Release test matrix](docs/qa/release-matrix.md)
- [Changelog](CHANGELOG.md)
- Release notes: [G1](docs/releases/G1.md) · [G2](docs/releases/G2.md) · [G3](docs/releases/G3.md) · [G4](docs/releases/G4.md) · [G5](docs/releases/G5.md)

## License

[MIT](LICENSE)
