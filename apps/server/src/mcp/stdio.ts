import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  defaultDataDir,
  isProcessAlive,
  readRuntimeInfo,
  type RuntimeInfo,
} from "../bootstrap/runtime.ts";
import { MCP_SESSION_HEADER } from "./http.ts";
import { JSON_RPC_ERRORS } from "./types.ts";

export interface StdioBridgeTarget {
  mcpUrl: string;
  mcpToken: string;
}

export interface StdioBridgeOptions {
  input?: Readable;
  output?: Writable;
  stderr?: Writable;
  fetchImpl?: typeof fetch;
  resolveTarget: () => Promise<StdioBridgeTarget>;
}

function writeJsonLine(stream: Writable, payload: unknown): void {
  stream.write(JSON.stringify(payload) + "\n");
}

/**
 * Bridges newline-delimited MCP JSON-RPC over stdio to a running Relay daemon's
 * Streamable HTTP `/mcp` endpoint. All diagnostics go to stderr so stdout stays
 * valid MCP JSON-RPC.
 */
export function createStdioBridge(options: StdioBridgeOptions) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const fetchImpl = options.fetchImpl ?? fetch;

  let sessionId: string | undefined;
  let cachedTarget: StdioBridgeTarget | null = null;

  async function getTarget(forceRefresh = false): Promise<StdioBridgeTarget> {
    if (!forceRefresh && cachedTarget) return cachedTarget;
    cachedTarget = await options.resolveTarget();
    return cachedTarget;
  }

  async function forwardLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeJsonLine(output, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: JSON_RPC_ERRORS.PARSE_ERROR,
          message: "Parse error: invalid JSON",
        },
      });
      return;
    }

    const requestId =
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "id" in parsed
        ? (parsed as { id?: string | number | null }).id
        : undefined;

    try {
      let target = await getTarget(false);
      let res: Response;
      try {
        res = await sendRequest(fetchImpl, target, trimmed, sessionId);
      } catch {
        // Retry once with refreshed runtime.json in case the daemon restarted.
        sessionId = undefined;
        target = await getTarget(true);
        res = await sendRequest(fetchImpl, target, trimmed, sessionId);
      }

      const returnedSession = res.headers.get(MCP_SESSION_HEADER);
      if (returnedSession) {
        sessionId = returnedSession;
      }

      if (res.status === 202 || res.status === 204) {
        return;
      }

      const text = await res.text();
      if (!res.ok) {
        if (requestId !== undefined) {
          writeJsonLine(output, {
            jsonrpc: "2.0",
            id: requestId,
            error: {
              code: JSON_RPC_ERRORS.INTERNAL_ERROR,
              message: `Relay MCP server returned HTTP ${res.status}: ${text}`,
            },
          });
        } else {
          stderr.write(`[relay-mcp] HTTP ${res.status}: ${text}\n`);
        }
        return;
      }

      if (text.trim()) {
        output.write(text.trim() + "\n");
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to reach Relay daemon";
      if (requestId !== undefined) {
        writeJsonLine(output, {
          jsonrpc: "2.0",
          id: requestId,
          error: {
            code: JSON_RPC_ERRORS.INTERNAL_ERROR,
            message,
          },
        });
      } else {
        stderr.write(`[relay-mcp] ${message}\n`);
      }
    }
  }

  function start(): Promise<void> {
    return new Promise((resolve) => {
      const rl = createInterface({ input, crlfDelay: Infinity });
      let chain = Promise.resolve();
      rl.on("line", (line) => {
        chain = chain.then(() => forwardLine(line));
      });
      rl.on("close", () => {
        void chain.finally(async () => {
          if (sessionId && cachedTarget) {
            await fetchImpl(cachedTarget.mcpUrl, {
              method: "DELETE",
              headers: {
                authorization: `Bearer ${cachedTarget.mcpToken}`,
                [MCP_SESSION_HEADER]: sessionId,
              },
            }).catch(() => {});
          }
          resolve();
        });
      });
    });
  }

  return { start, forwardLine };
}

async function sendRequest(
  fetchImpl: typeof fetch,
  target: StdioBridgeTarget,
  body: string,
  sessionId?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${target.mcpToken}`,
  };
  if (sessionId) {
    headers[MCP_SESSION_HEADER] = sessionId;
  }
  return fetchImpl(target.mcpUrl, {
    method: "POST",
    headers,
    body,
  });
}

function getLiveRuntime(dataDir: string): RuntimeInfo | null {
  const info = readRuntimeInfo(dataDir);
  if (!info) return null;
  if (!isProcessAlive(info.pid)) return null;
  return info;
}

async function waitForRuntime(
  dataDir: string,
  timeoutMs = 10_000,
): Promise<RuntimeInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const live = getLiveRuntime(dataDir);
    if (live) return live;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

export async function resolveDaemonTarget(options: {
  url?: string;
  token?: string;
  dataDir?: string;
  autoStart?: boolean;
  allowApprovals?: boolean;
  stderr?: Writable;
}): Promise<StdioBridgeTarget> {
  const explicitUrl = options.url ?? process.env.RELAY_MCP_URL;
  const explicitToken = options.token ?? process.env.RELAY_MCP_TOKEN;
  if (explicitUrl && explicitToken) {
    return { mcpUrl: explicitUrl, mcpToken: explicitToken };
  }

  const dataDir = options.dataDir ?? defaultDataDir();
  const existing = getLiveRuntime(dataDir);
  if (existing) {
    return { mcpUrl: existing.mcpUrl, mcpToken: existing.mcpToken };
  }

  if (options.autoStart) {
    const cliEntry = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "bootstrap",
      "cli.js",
    );
    const args = [cliEntry, "daemon", "--data-dir", dataDir];
    if (options.allowApprovals) args.push("--mcp-allow-approvals");
    options.stderr?.write(
      `[relay-mcp] Starting Relay background daemon...\n`,
    );
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, RELAY_DATA_DIR: dataDir },
    });
    child.unref();
    const started = await waitForRuntime(dataDir, 10_000);
    if (started) {
      return { mcpUrl: started.mcpUrl, mcpToken: started.mcpToken };
    }
    throw new Error(
      `Timed out waiting for Relay daemon to start in ${dataDir}.`,
    );
  }

  throw new Error(
    `Relay daemon is not running (no live runtime.json in ${dataDir}). Start Relay with 'relay daemon' (or 'npm start'), or pass --auto-start to 'relay mcp'.`,
  );
}
