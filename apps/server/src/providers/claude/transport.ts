import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fail } from "../../store/errors.ts";

export type ClaudeStreamMessage = Record<string, unknown>;

export interface ClaudeTransport {
  send(message: ClaudeStreamMessage): void;
  onMessage(listener: (message: ClaudeStreamMessage) => void): void;
  onClose(listener: (reason?: string) => void): void;
  interrupt?(): void;
  close(): void;
}

/**
 * Wraps a `claude` headless stream-json child process over stdio without
 * invoking a shell.
 */
export function createClaudeStdioTransport(
  child: ChildProcessWithoutNullStreams,
): ClaudeTransport {
  const messageListeners = new Set<(message: ClaudeStreamMessage) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  let closed = false;

  const notifyClose = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener(reason);
  };

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as ClaudeStreamMessage;
      for (const listener of messageListeners) listener(parsed);
    } catch {
      // Ignore non-JSON stdout lines.
    }
  });

  child.on("error", (err) => notifyClose(err.message));
  child.on("exit", (code, signal) => {
    notifyClose(
      signal
        ? `Claude Code process killed by signal ${signal}`
        : `Claude Code process exited with code ${code ?? "unknown"}`,
    );
  });

  return {
    send(message) {
      if (closed || !child.stdin.writable) {
        fail("provider_unavailable", "Claude Code transport is closed");
      }
      child.stdin.write(JSON.stringify(message) + "\n");
    },
    onMessage(listener) {
      messageListeners.add(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
    },
    interrupt() {
      if (!closed && !child.killed) {
        child.kill("SIGINT");
      }
    },
    close() {
      if (closed) return;
      lines.close();
      if (!child.killed) child.kill("SIGTERM");
      notifyClose("Transport closed");
    },
  };
}
