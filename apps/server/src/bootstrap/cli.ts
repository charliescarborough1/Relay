#!/usr/bin/env node
import { createStdioBridge, resolveDaemonTarget } from "../mcp/index.ts";
import { parseStartArgs, startRelayServer } from "./main.ts";
import {
  defaultDataDir,
  isProcessAlive,
  readRuntimeInfo,
} from "./runtime.ts";

function printHelp(): void {
  console.log(`Relay CLI

Usage:
  relay start [options]       Start Relay interactively (prints browser pairing code + MCP URL)
  relay daemon [options]      Start Relay headlessly in the background (with MCP enabled)
  relay mcp [options]         Run the stdio MCP bridge for desktop UI agents (Claude, Cursor, etc.)
  relay status [options]      Show running Relay daemon status and MCP client config snippet

Start / Daemon options:
  --port <port>               Loopback port to bind (default: 0 / ephemeral, or RELAY_PORT)
  --host <host>               Loopback host (default: 127.0.0.1, or RELAY_HOST)
  --data-dir <dir>            Workspace data directory (default: ~/Library/Application Support/Relay)
  --temporary                 Use an ephemeral in-memory database (start only)
  --mcp-allow-approvals       Allow MCP agents to approve plans, start runs, and resolve decisions
                              (default: disabled; approvals remain human-only in the Relay UI)

MCP bridge options:
  --url <mcpUrl>              Explicit Relay MCP HTTP URL (default: auto-discovered from runtime.json)
  --token <mcpToken>          Explicit Relay MCP bearer token (default: auto-discovered from runtime.json)
  --data-dir <dir>            Data directory containing runtime.json
  --auto-start                Auto-start the Relay background daemon if not already running
  --mcp-allow-approvals       When combined with --auto-start, start daemon with approval tools enabled
`);
}

function getFlagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1 || index + 1 >= argv.length) return undefined;
  return argv[index + 1];
}

async function run(): Promise<void> {
  const [command = "help", ...rest] = process.argv.slice(2);

  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "start") {
    await startRelayServer(parseStartArgs(rest));
    return;
  }

  if (command === "daemon") {
    await startRelayServer({
      ...parseStartArgs(rest),
      daemon: true,
    });
    return;
  }

  if (command === "mcp") {
    const url = getFlagValue(rest, "--url");
    const token = getFlagValue(rest, "--token");
    const dataDir = getFlagValue(rest, "--data-dir") ?? defaultDataDir();
    const autoStart = rest.includes("--auto-start");
    const allowApprovals =
      rest.includes("--mcp-allow-approvals") ||
      process.env.RELAY_MCP_ALLOW_APPROVALS === "1";

    const bridge = createStdioBridge({
      resolveTarget: () =>
        resolveDaemonTarget({
          url,
          token,
          dataDir,
          autoStart,
          allowApprovals,
          stderr: process.stderr,
        }),
    });
    await bridge.start();
    return;
  }

  if (command === "status") {
    const dataDir = getFlagValue(rest, "--data-dir") ?? defaultDataDir();
    const info = readRuntimeInfo(dataDir);
    if (!info || !isProcessAlive(info.pid)) {
      console.log(`Relay daemon is not running (checked ${dataDir}).`);
      process.exitCode = 1;
      return;
    }
    console.log(
      JSON.stringify(
        {
          running: true,
          pid: info.pid,
          url: info.url,
          mcpUrl: info.mcpUrl,
          allowApprovals: info.allowApprovals,
          startedAt: info.startedAt,
          mcpServersExample: {
            relay: {
              command: "relay",
              args: ["mcp", "--auto-start"],
            },
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

await run();
