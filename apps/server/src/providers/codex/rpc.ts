import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fail } from "../../store/errors.ts";

export interface JsonRpcRequestMessage {
  jsonrpc?: "2.0";
  id: string | number;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotificationMessage {
  jsonrpc?: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcResponseMessage {
  jsonrpc?: "2.0";
  id: string | number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export type JsonRpcIncoming =
  | JsonRpcRequestMessage
  | JsonRpcNotificationMessage
  | JsonRpcResponseMessage;

export interface JsonRpcTransport {
  send(message: Record<string, unknown>): void;
  onMessage(listener: (message: JsonRpcIncoming) => void): void;
  onClose(listener: (reason?: string) => void): void;
  close(): void;
}

/**
 * Wraps a `codex app-server` child process using newline-delimited JSON-RPC
 * over stdio without invoking a shell.
 */
export function createStdioRpcTransport(
  child: ChildProcessWithoutNullStreams,
): JsonRpcTransport {
  const messageListeners = new Set<(message: JsonRpcIncoming) => void>();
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
      const parsed = JSON.parse(trimmed) as JsonRpcIncoming;
      for (const listener of messageListeners) listener(parsed);
    } catch {
      // Ignore malformed lines from non-JSON stdout noise.
    }
  });

  child.on("error", (err) => notifyClose(err.message));
  child.on("exit", (code, signal) => {
    notifyClose(
      signal
        ? `Codex app-server killed by signal ${signal}`
        : `Codex app-server exited with code ${code ?? "unknown"}`,
    );
  });

  return {
    send(message) {
      if (closed || !child.stdin.writable) {
        fail("provider_unavailable", "Codex app-server transport is closed");
      }
      child.stdin.write(JSON.stringify(message) + "\n");
    },
    onMessage(listener) {
      messageListeners.add(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
    },
    close() {
      if (closed) return;
      lines.close();
      if (!child.killed) child.kill("SIGTERM");
      notifyClose("Transport closed");
    },
  };
}

export class CodexRpcClient {
  #nextId = 1;
  #pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  #closed = false;
  readonly #transport: JsonRpcTransport;
  readonly #onNotification: (method: string, params: unknown) => void;
  readonly #onRequest: (
    id: string | number,
    method: string,
    params: unknown,
  ) => void;
  readonly #onDisconnect: (reason?: string) => void;

  constructor(options: {
    transport: JsonRpcTransport;
    onNotification: (method: string, params: unknown) => void;
    onRequest: (id: string | number, method: string, params: unknown) => void;
    onDisconnect: (reason?: string) => void;
  }) {
    this.#transport = options.transport;
    this.#onNotification = options.onNotification;
    this.#onRequest = options.onRequest;
    this.#onDisconnect = options.onDisconnect;

    this.#transport.onMessage((msg) => {
      if ("id" in msg && !("method" in msg)) {
        const pending = this.#pending.get(msg.id);
        if (!pending) return;
        this.#pending.delete(msg.id);
        if (msg.error) {
          pending.reject(
            new Error(msg.error.message ?? "Codex JSON-RPC request failed"),
          );
        } else {
          pending.resolve(msg.result);
        }
        return;
      }
      if ("id" in msg && "method" in msg) {
        this.#onRequest(msg.id, msg.method, msg.params);
        return;
      }
      if ("method" in msg) {
        this.#onNotification(msg.method, msg.params);
      }
    });

    this.#transport.onClose((reason) => {
      if (this.#closed) return;
      this.#closed = true;
      for (const pending of this.#pending.values()) {
        pending.reject(
          new Error(reason ?? "Codex app-server connection lost"),
        );
      }
      this.#pending.clear();
      this.#onDisconnect(reason);
    });
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.#closed) {
      return Promise.reject(
        new Error("Codex app-server connection is closed"),
      );
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      try {
        this.#transport.send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error("Send failed"));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.#closed) return;
    this.#transport.send({ jsonrpc: "2.0", method, params });
  }

  respond(id: string | number, result: unknown): void {
    if (this.#closed) {
      fail("provider_unavailable", "Codex app-server connection is closed");
    }
    this.#transport.send({ jsonrpc: "2.0", id, result });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      pending.reject(new Error("Codex app-server connection closed"));
    }
    this.#pending.clear();
    this.#transport.close();
  }
}
