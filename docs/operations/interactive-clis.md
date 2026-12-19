# Interactive CLIs in Relay Terminals (Claude Code, Codex, Antigravity, Ollama)

Relay's 1-, 2-, and 4-pane terminal grid can run **Claude Code (`claude`)**, **Codex (`codex`)**, **Antigravity (`agy`)**, and **Ollama (`ollama run <model>`)** side-by-side inside Relay-owned private `tmux` sessions.

## How interactive CLIs find login and configuration

- Relay isolates `tmux` itself using `-f /dev/null -S <private-0700-socket>` so your `~/.tmux.conf` never interferes with Relay's pane management.
- Unlike the harmless `fixture` profile (which runs with an isolated `HOME` inside the socket directory), interactive CLI profiles (`claude`, `codex`, `agy`, `ollama`) inherit your operator environment:
  - `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `TERM=xterm-256color`.
  - `PATH` augmented with `~/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin` (so `agy` and `claude` under `~/.local/bin` are found even without login shell startup files).
  - Optional CLI config/auth variables when already set in the shell that launched Relay: `OLLAMA_HOST`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `AGY_HOME`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`.
- **Login locations**:
  - `claude`: `~/.claude` (or `CLAUDE_CONFIG_DIR`)
  - `codex`: `~/.codex` (or `CODEX_HOME`)
  - `agy`: `~/.gemini` / `~/.config` (or `AGY_HOME`)
  - `ollama`: connects to `OLLAMA_HOST` (defaults to `http://127.0.0.1:11434` if unset)
- Sign into each CLI once in a normal terminal on the Mac before starting Relay so its local credentials/session exist under `HOME`. Relay never stores or backs up CLI credentials.

## Ollama host behavior (interactive vs. summaries)

- **Interactive Terminals (`ollama` role with Execution = `Interactive`)**:
  - Launches `ollama run <role.model>` using the operator-configured `OLLAMA_HOST` (for example, `OLLAMA_HOST=http://192.0.2.10:11434`).
  - Before creating a tmux session or worktree, Relay checks `GET <OLLAMA_HOST>/api/tags` and surfaces explicit errors if the `ollama` binary is missing, the role's model is missing/unset, the Ollama server is unreachable, or the requested model is not installed on that server.
- **Project Summaries (`apps/server/src/providers/ollama` + `summaries`)**:
  - Remains strictly **localhost-only (`127.0.0.1:11434`)** to preserve local-only privacy guarantees for automated summary generation.

## Live 4-pane verification checklist on the target Mac

1. Confirm prerequisites in the shell where you start Relay:
   ```sh
   which claude codex agy ollama
   echo "$OLLAMA_HOST"
   curl -fsS "${OLLAMA_HOST:-http://127.0.0.1:11434}/api/tags" | head -c 300
   ```
2. Build and start Relay with a disposable profile:
   ```sh
   npm run build
   npm run start:temp
   ```
3. Pair the browser with the printed one-time code.
4. Add or import a disposable Git repository, then set **Project trust** to **Isolated worktree** (each interactive pane gets its own Git worktree, leaving your source checkout untouched).
5. Open **Team** and create four roles with **Execution = Interactive**:
   - `Claude Code` -> Provider `claude`, Model `default`
   - `Codex` -> Provider `codex`, Model `default`
   - `Antigravity` -> Provider `agy`, Model `default`
   - `Ollama` -> Provider `ollama`, Model `qwen2.5-coder:7b`
6. Open **Terminals**, choose the **4-pane** layout, assign each pane to one of the four roles, and click **Start session** in each pane.
7. Verify:
   - All four panes start and render in xterm.js simultaneously.
   - Focusing one pane and sending input reaches only that pane.
   - Switching to **Work** and back to **Terminals** (or reloading the page) detaches and reconnects to the same surviving sessions without creating duplicates.
   - Clicking **Stop** ends each session intentionally, and `git status` in the original repository checkout is unchanged.
