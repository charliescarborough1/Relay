# R-03 · Live terminal attachment on macOS

Use node-pty to start a tmux **client** against a private Unix-domain socket. tmux owns the session and pane process, so the client can exit and a new client can redraw the same session. On tmux 3.8a, use the session ID returned by `new-session -P -F '#{session_id}'` to address the session on that socket. The `=relay-proof` target failed for `set-option` on this version. Job 11 needs to validate the stored session identity and socket before reconnecting, and treat user disconnect, interrupt, and explicit stop as distinct operations.

## Verified host

| Component | Verified |
| --- | --- |
| Host | Intel x86_64, macOS 15 |
| Node and npm | 24.14.1 and 11.11.0 |
| tmux | 3.8a |
| node-pty | 1.1.0, bundled `darwin-x64` prebuild with executable helper |
| Toolchain present | Xcode Command Line Tools, Apple clang 17.0.0, Python 3.14.8 |

The proof uses a disposable directory as cwd and HOME, with a mode-0700 parent for the socket. It runs a fixed Node fixture, bypasses user tmux configuration, bounds captured PTY output, and kills only the experiment's tmux server on cleanup. The runner and fixture open no network sockets. tmux listens on the private Unix-domain socket. There are no application routes, registrations, or migrations for this job.

## Reproduce

Run against the pinned dependencies on the verified Intel host. The offline flag was used on this host because all packages were already cached.

```sh
npm ci --no-audit --no-fund --offline
chmod u+x node_modules/node-pty/prebuilds/darwin-x64/spawn-helper
./node_modules/.bin/tsx experiments/pty/prove.ts
```

On a clean install the packaged helper had mode 0644 and node-pty raised `Error: posix_spawnp failed.` Adding owner execute permission to that **worktree-local** file was sufficient. Packaging must preserve executable permissions and smoke-test a real PTY spawn. Importing node-pty alone can succeed in a broken install.

The first passing run reported the following. PIDs can vary across runs.

```text
Detached with zero clients and reattached to pane/process %0 37424
Fresh client saw the original output: fixture echo 1 café 雪 ✓
Fixture and pane sizes: 104x34, then 92x28
Ctrl+C reached fixture PID 37424, which still reported echoes=1
Removed the private Unix socket and temporary workspace
```

The fixture emitted the UTF-8 text in response to typed input. Prefix Ctrl+B followed by d exited the first client cleanly. The second client's output buffer started empty and received tmux's redraw. The pane and fixture both reported the new geometry. Sending Ctrl+C through the second client triggered the fixture's SIGINT handler, and its subsequent status confirmed the same PID and preserved input count.

Two concurrent reruns passed with distinct fixture PIDs. Afterward, no proof directories or fixture processes remained. On the same worktree, `npm run build` passed and `npm test` passed all 11 tests.

## When the native module is unavailable

First verify that the pinned prebuild matches the Node architecture and that its bundled helper is executable. If the matching prebuild cannot run, try `npm_config_build_from_source=true npm rebuild node-pty` in a disposable checkout with the Command Line Tools, a node-gyp-compatible Python, and matching Node headers available. Rerun the proof against the rebuilt module. Source compilation was not exercised on this host.

If neither route works, expose the live-terminal capability as unavailable and keep embedded terminal attachment disabled. A local operator may attach manually with `tmux -S <verified-socket> attach-session -t '<verified-session-id>'` to a surviving Relay session they own. Job 11 should surface a spawn diagnostic and confirm the session identity before exposing that command.

Apple Silicon, other macOS or runtime versions, app packaging, and Relay service restart recovery remain pending. Interactive Codex CLI and Claude Code combinations were not exercised. Managed Codex app-server, Claude Agent SDK, and Ollama were outside this terminal test. The proof used synthetic input and launched no agents or providers.
