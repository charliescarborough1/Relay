import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { spawn as spawnPty, type IPty } from "node-pty";
import { fail } from "../store/errors.ts";

let spawnHelperChecked = false;

function ensureNodePtySpawnHelperExecutable(): void {
  if (spawnHelperChecked || process.platform === "win32") return;
  spawnHelperChecked = true;
  try {
    const req = createRequire(import.meta.url);
    const pkgDir = dirname(req.resolve("node-pty/package.json"));
    const candidates = [
      join(pkgDir, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
      join(pkgDir, "build", "Release", "spawn-helper"),
    ];
    for (const helperPath of candidates) {
      if (!existsSync(helperPath)) continue;
      const stat = statSync(helperPath);
      if (stat.isFile() && (stat.mode & 0o111) === 0) {
        chmodSync(helperPath, stat.mode | 0o755);
      }
    }
  } catch {
    // Best-effort safeguard; spawnPty will report if helper is still unusable.
  }
}

export interface RuntimeIdentity {
  readonly socketName: string;
  readonly tmuxSessionId: string;
  readonly paneId: string;
  readonly panePid: number;
}

export type SessionInspection =
  | { status: "alive"; paneId: string; panePid: number }
  | { status: "exited"; exitCode: number }
  | { status: "missing" }
  | { status: "mismatch" };

export interface PtyClient {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(listener: (chunk: string) => void): void;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
}

export interface TmuxDriver {
  startSession(options: {
    socketDir: string;
    socketName: string;
    sessionName: string;
    cwd: string;
    cols: number;
    rows: number;
    command: string;
    args: readonly string[];
    env?: Record<string, string>;
  }): RuntimeIdentity;
  inspectSession(
    socketDir: string,
    identity: RuntimeIdentity,
  ): SessionInspection;
  attachClient(options: {
    socketDir: string;
    identity: RuntimeIdentity;
    cols: number;
    rows: number;
    readOnly: boolean;
  }): PtyClient;
  killSession(socketDir: string, identity: RuntimeIdentity): void;
  sendKeys?(socketDir: string, identity: RuntimeIdentity, text: string): void;
}

const SOCKET_NAME_RE = /^[A-Za-z0-9._-]+$/;
const TMUX_SESSION_RE = /^\$\d+$/;
const PANE_ID_RE = /^%\d+$/;

export function formatRuntimeIdentity(identity: RuntimeIdentity): string {
  return `tmux:${identity.socketName}:${identity.tmuxSessionId}:${identity.paneId}:${identity.panePid}`;
}

export function parseRuntimeIdentity(raw: string): RuntimeIdentity | null {
  const parts = raw.split(":");
  if (parts.length !== 5 || parts[0] !== "tmux") return null;
  const [, socketName, tmuxSessionId, paneId, pidRaw] = parts;
  if (
    !socketName ||
    !SOCKET_NAME_RE.test(socketName) ||
    socketName === "." ||
    socketName === ".."
  )
    return null;
  if (!tmuxSessionId || !TMUX_SESSION_RE.test(tmuxSessionId)) return null;
  if (!paneId || !PANE_ID_RE.test(paneId)) return null;
  const panePid = Number(pidRaw);
  if (!Number.isSafeInteger(panePid) || panePid <= 0) return null;
  return { socketName, tmuxSessionId, paneId, panePid };
}

export function ensureSocketDir(socketDir: string): void {
  if (!existsSync(socketDir)) {
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  }
  const stat = lstatSync(socketDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail("denied_scope", "Terminal socket directory must be a real directory");
  }
  if ((stat.mode & 0o777) !== 0o700) {
    chmodSync(socketDir, 0o700);
  }
}

export function resolveSocketPath(
  socketDir: string,
  socketName: string,
): string {
  if (
    !SOCKET_NAME_RE.test(socketName) ||
    socketName === "." ||
    socketName === ".."
  ) {
    fail("invalid_input", "Invalid terminal socket name");
  }
  const socketPath = join(socketDir, socketName);
  if (Buffer.byteLength(socketPath, "utf8") >= 100) {
    fail(
      "invalid_input",
      "Terminal socket path exceeds macOS Unix-domain socket limit",
    );
  }
  return socketPath;
}

function buildTmuxEnv(
  socketDir: string,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  return {
    HOME: socketDir,
    XDG_CONFIG_HOME: socketDir,
    TMPDIR: socketDir,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    ...extraEnv,
  };
}

function execTmux(
  socketDir: string,
  socketPath: string,
  args: readonly string[],
  cwd = socketDir,
  extraEnv?: Record<string, string>,
): string {
  return execFileSync(
    "tmux",
    ["-u", "-f", "/dev/null", "-S", socketPath, ...args],
    {
      cwd,
      env: buildTmuxEnv(socketDir, extraEnv),
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

export function createTmuxDriver(): TmuxDriver {
  return {
    startSession({
      socketDir,
      socketName,
      sessionName,
      cwd,
      cols,
      rows,
      command,
      args,
      env,
    }) {
      ensureSocketDir(socketDir);
      const socketPath = resolveSocketPath(socketDir, socketName);
      const tmuxSessionId = execTmux(
        socketDir,
        socketPath,
        [
          "new-session",
          "-dP",
          "-F",
          "#{session_id}",
          "-s",
          sessionName,
          "-c",
          cwd,
          "-x",
          String(cols),
          "-y",
          String(rows),
          command,
          ...args,
        ],
        cwd,
        env,
      );
      if (!TMUX_SESSION_RE.test(tmuxSessionId)) {
        fail("internal_error", "Unexpected tmux session identifier");
      }
      execTmux(socketDir, socketPath, [
        "set-option",
        "-t",
        tmuxSessionId,
        "status",
        "off",
      ]);
      execTmux(socketDir, socketPath, [
        "set-option",
        "-t",
        tmuxSessionId,
        "remain-on-exit",
        "on",
      ]);
      execTmux(socketDir, socketPath, [
        "set-option",
        "-t",
        tmuxSessionId,
        "history-limit",
        "2000",
      ]);
      execTmux(socketDir, socketPath, [
        "set-hook",
        "-t",
        tmuxSessionId,
        "pane-died",
        `detach-client -s ${tmuxSessionId}`,
      ]);
      const paneLine = execTmux(socketDir, socketPath, [
        "list-panes",
        "-t",
        tmuxSessionId,
        "-F",
        "#{pane_id} #{pane_pid}",
      ]);
      const [paneId, pidRaw] = paneLine.split(/\s+/);
      const panePid = Number(pidRaw);
      if (
        !paneId ||
        !PANE_ID_RE.test(paneId) ||
        !Number.isSafeInteger(panePid) ||
        panePid <= 0
      ) {
        fail("internal_error", "Failed to verify tmux pane identity");
      }
      return { socketName, tmuxSessionId, paneId, panePid };
    },

    inspectSession(socketDir, identity) {
      const socketPath = resolveSocketPath(socketDir, identity.socketName);
      if (!existsSync(socketPath)) return { status: "missing" };
      const stat = lstatSync(socketPath);
      if (!stat.isSocket()) return { status: "missing" };

      let paneLine: string;
      try {
        paneLine = execTmux(socketDir, socketPath, [
          "list-panes",
          "-t",
          identity.tmuxSessionId,
          "-F",
          "#{pane_id}|#{pane_pid}|#{pane_dead}|#{pane_dead_status}",
        ]);
      } catch {
        return { status: "missing" };
      }

      const firstLine = paneLine.split("\n")[0]?.trim() ?? "";
      const [paneId, pidRaw, paneDead, deadStatusRaw] = firstLine.split("|");
      if (paneId !== identity.paneId) {
        return { status: "mismatch" };
      }
      if (paneDead === "1") {
        const parsedCode = Number(deadStatusRaw);
        return {
          status: "exited",
          exitCode: Number.isSafeInteger(parsedCode) ? parsedCode : 1,
        };
      }
      const panePid = Number(pidRaw);
      if (panePid !== identity.panePid) {
        return { status: "mismatch" };
      }
      return { status: "alive", paneId, panePid };
    },

    attachClient({ socketDir, identity, cols, rows, readOnly }) {
      const socketPath = resolveSocketPath(socketDir, identity.socketName);
      const args = [
        "-u",
        "-f",
        "/dev/null",
        "-S",
        socketPath,
        "attach-session",
        ...(readOnly ? ["-r"] : []),
        "-t",
        identity.tmuxSessionId,
      ];
      let pty: IPty;
      try {
        ensureNodePtySpawnHelperExecutable();
        pty = spawnPty("tmux", args, {
          name: "xterm-256color",
          cols,
          rows,
          cwd: socketDir,
          env: buildTmuxEnv(socketDir),
        });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "PTY spawn failed";
        fail(
          "provider_unavailable",
          `Live terminal attachment unavailable: ${message}`,
        );
      }
      return {
        write: (data) => pty.write(data),
        resize: (c, r) => pty.resize(c, r),
        kill: () => pty.kill(),
        onData: (listener) => {
          pty.onData(listener);
        },
        onExit: (listener) => {
          pty.onExit(listener);
        },
      };
    },

    killSession(socketDir, identity) {
      const socketPath = resolveSocketPath(socketDir, identity.socketName);
      if (!existsSync(socketPath)) return;
      try {
        if (!lstatSync(socketPath).isSocket()) return;
      } catch {
        return;
      }
      const inspected = this.inspectSession(socketDir, identity);
      if (inspected.status === "alive" || inspected.status === "exited") {
        try {
          execTmux(socketDir, socketPath, [
            "kill-session",
            "-t",
            identity.tmuxSessionId,
          ]);
        } catch {
          // Session may have already exited between inspect and kill.
        }
      }
      try {
        const remaining = execTmux(socketDir, socketPath, [
          "list-sessions",
          "-F",
          "#{session_id}",
        ]);
        if (!remaining) {
          execTmux(socketDir, socketPath, ["kill-server"]);
        }
      } catch {
        // No sessions remain or server already exited.
      }
      if (existsSync(socketPath)) {
        try {
          // Only remove the socket if no tmux server is listening anymore.
          execTmux(socketDir, socketPath, ["list-sessions"]);
        } catch {
          rmSync(socketPath, { force: true });
        }
      }
    },

    sendKeys(socketDir, identity, text) {
      const socketPath = resolveSocketPath(socketDir, identity.socketName);
      if (!existsSync(socketPath)) {
        fail("stale_state", "Terminal session socket is no longer active");
      }
      // Send literal text followed by Enter so interactive CLIs receive the prompt cleanly.
      execTmux(socketDir, socketPath, [
        "send-keys",
        "-t",
        identity.paneId,
        "-l",
        "--",
        text,
      ]);
      execTmux(socketDir, socketPath, [
        "send-keys",
        "-t",
        identity.paneId,
        "Enter",
      ]);
    },
  };
}
