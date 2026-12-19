import {
  existsSync,
  lstatSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isLoopbackHost } from "./preflight.ts";

export interface DiagnosticsOptions {
  appSupportDir?: string;
  socketDir?: string;
  worktreesRoot?: string;
  healthUrl?: string;
}

export interface DiagnosticsReport {
  readonly ok: boolean;
  readonly appSupportDir: string;
  readonly database: {
    readonly path: string;
    readonly exists: boolean;
    readonly mode: string | null;
    readonly integrityOk: boolean | null;
    readonly sizeBytes: number | null;
  };
  readonly sockets: {
    readonly dir: string;
    readonly exists: boolean;
    readonly activeSockets: number;
  };
  readonly worktrees: {
    readonly dir: string;
    readonly exists: boolean;
    readonly entries: number;
  };
  readonly health: {
    readonly url: string | null;
    readonly reachable: boolean | null;
  };
}

/**
 * Collects local service diagnostics (database integrity, private tmux sockets,
 * worktrees, and loopback health) without printing secrets or credentials.
 */
export async function collectDiagnostics(
  options: DiagnosticsOptions = {},
): Promise<DiagnosticsReport> {
  const appSupportDir =
    options.appSupportDir ??
    join(homedir(), "Library", "Application Support", "Relay");
  const socketDir = options.socketDir ?? join(appSupportDir, "sockets");
  const worktreesRoot = options.worktreesRoot ?? join(appSupportDir, "worktrees");
  const dbPath = join(appSupportDir, "relay.sqlite");

  let dbExists = false;
  let dbMode: string | null = null;
  let dbIntegrity: boolean | null = null;
  let dbSize: number | null = null;

  if (existsSync(dbPath)) {
    dbExists = true;
    const stat = statSync(dbPath);
    dbSize = stat.size;
    dbMode = (stat.mode & 0o777).toString(8).padStart(4, "0");
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db.prepare("PRAGMA quick_check").get() as
          | { quick_check?: string }
          | undefined;
        dbIntegrity = row?.quick_check === "ok";
      } finally {
        db.close();
      }
    } catch {
      dbIntegrity = false;
    }
  }

  let socketsExists = false;
  let activeSockets = 0;
  if (existsSync(socketDir) && lstatSync(socketDir).isDirectory()) {
    socketsExists = true;
    for (const entry of readdirSync(socketDir)) {
      try {
        if (lstatSync(join(socketDir, entry)).isSocket()) {
          activeSockets += 1;
        }
      } catch {
        continue;
      }
    }
  }

  let worktreesExists = false;
  let worktreeEntries = 0;
  if (existsSync(worktreesRoot) && lstatSync(worktreesRoot).isDirectory()) {
    worktreesExists = true;
    worktreeEntries = readdirSync(worktreesRoot).length;
  }

  let healthUrl: string | null = null;
  let reachable: boolean | null = null;
  if (options.healthUrl) {
    const parsed = new URL(options.healthUrl);
    if (!isLoopbackHost(parsed.hostname)) {
      throw new Error(
        `Refusing non-loopback health probe host '${parsed.hostname}'`,
      );
    }
    healthUrl = options.healthUrl;
    try {
      const response = await fetch(options.healthUrl);
      reachable = response.ok;
    } catch {
      reachable = false;
    }
  }

  const ok = (!dbExists || dbIntegrity === true) && (reachable === null || reachable);

  return {
    ok,
    appSupportDir,
    database: {
      path: dbPath,
      exists: dbExists,
      mode: dbMode,
      integrityOk: dbIntegrity,
      sizeBytes: dbSize,
    },
    sockets: {
      dir: socketDir,
      exists: socketsExists,
      activeSockets,
    },
    worktrees: {
      dir: worktreesRoot,
      exists: worktreesExists,
      entries: worktreeEntries,
    },
    health: {
      url: healthUrl,
      reachable,
    },
  };
}
