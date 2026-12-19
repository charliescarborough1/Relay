import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { safeUpgrade } from "../maintenance/index.ts";
import { MCP_PATH } from "../mcp/index.ts";
import { createLocalServer } from "./local.ts";
import { migrations } from "./registry.ts";
import {
  defaultDataDir,
  isLoopbackHost,
  removeRuntimeInfo,
  writeRuntimeInfo,
} from "./runtime.ts";

export interface StartRelayOptions {
  temporary?: boolean;
  daemon?: boolean;
  host?: string;
  port?: number;
  dataDir?: string;
  mcpToken?: string;
  mcpAllowApprovals?: boolean;
}

export function parseStartArgs(argv: readonly string[]): StartRelayOptions {
  const options: StartRelayOptions = {
    temporary: argv.includes("--temporary"),
    daemon: argv.includes("--daemon") || process.env.RELAY_DAEMON === "1",
    host: process.env.RELAY_HOST || "127.0.0.1",
    dataDir: process.env.RELAY_DATA_DIR || undefined,
    mcpToken: process.env.RELAY_MCP_TOKEN || undefined,
    mcpAllowApprovals:
      argv.includes("--mcp-allow-approvals") ||
      process.env.RELAY_MCP_ALLOW_APPROVALS === "1",
  };

  const envPort = process.env.RELAY_PORT;
  if (envPort !== undefined && envPort !== "") {
    const parsed = Number(envPort);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      options.port = parsed;
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: ${argv[i]}`);
      }
      options.port = parsed;
    } else if (arg === "--data-dir" && argv[i + 1]) {
      options.dataDir = argv[++i];
    } else if (arg === "--host" && argv[i + 1]) {
      options.host = argv[++i];
    } else if (arg === "--mcp-token" && argv[i + 1]) {
      options.mcpToken = argv[++i];
    }
  }

  return options;
}

export async function startRelayServer(options: StartRelayOptions = {}) {
  const temporary = options.temporary ?? false;
  const daemon = options.daemon ?? false;
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const dataDir = options.dataDir ?? defaultDataDir();
  const mcpAllowApprovals = options.mcpAllowApprovals ?? false;

  if (!isLoopbackHost(host)) {
    throw new Error(`Refusing non-loopback host '${host}'. Relay is loopback-only.`);
  }

  if (!daemon && (!process.stdout.isTTY || !process.stdin.isTTY)) {
    throw new Error(
      "Start Relay in an interactive terminal to display the pairing code privately, or pass --daemon for background mode.",
    );
  }

  const dbPath = join(dataDir, "relay.sqlite");
  if (!temporary) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    if (existsSync(dbPath)) {
      safeUpgrade({
        dbPath,
        backupsDir: join(dataDir, "backups"),
        migrations,
      });
    }
  }

  const { app, issueCode, mcpToken } = await createLocalServer(
    temporary ? ":memory:" : dbPath,
    undefined,
    {
      autoSchedule: true,
      mcpToken: options.mcpToken,
      mcpAllowApprovals,
    },
  );

  try {
    const address = await app.listen({ host, port });
    const parsedUrl = new URL(address);
    const actualPort = Number(parsedUrl.port);
    const mcpUrl = `${parsedUrl.origin}${MCP_PATH}`;

    if (!temporary) {
      writeRuntimeInfo(dataDir, {
        pid: process.pid,
        host: parsedUrl.hostname,
        port: actualPort,
        url: address,
        mcpUrl,
        mcpToken,
        allowApprovals: mcpAllowApprovals,
        startedAt: new Date().toISOString(),
      });
    }

    console.log(
      temporary
        ? "Relay temporary workspace"
        : daemon
          ? "Relay background daemon"
          : "Relay local workspace",
      address,
    );
    console.log(
      `Relay MCP endpoint: ${mcpUrl} (approvals: ${mcpAllowApprovals ? "enabled" : "human-only"})`,
    );

    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      if (!daemon && process.stdin.isTTY) {
        process.stdin.off("data", pair);
        process.stdin.pause();
      }
      if (!temporary) {
        removeRuntimeInfo(dataDir, process.pid);
      }
      await app.close();
    }

    function pair() {
      console.log("Single-use pairing code (5 minutes)", issueCode());
    }

    if (!daemon) {
      pair();
      console.log("Press Enter for a new code or Ctrl+C to stop.");
      process.stdin.on("data", pair);
      process.stdin.once("end", close);
    }

    process.once("SIGINT", close);
    process.once("SIGTERM", close);
    return { app, address, mcpUrl, mcpToken, close };
  } catch (error) {
    if (!temporary) {
      removeRuntimeInfo(dataDir, process.pid);
    }
    await app.close();
    throw error;
  }
}

const isDirectEntry =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectEntry) {
  await startRelayServer(parseStartArgs(process.argv.slice(2)));
}
