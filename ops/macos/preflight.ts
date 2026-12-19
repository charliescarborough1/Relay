import { accessSync, constants, lstatSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export interface BinaryStatus {
  readonly name: string;
  readonly required: boolean;
  readonly path: string | null;
  readonly available: boolean;
}

export interface PreflightReport {
  readonly ok: boolean;
  readonly host: string;
  readonly appSupportDir: string;
  readonly binaries: readonly BinaryStatus[];
  readonly spawnHelper: {
    readonly path: string;
    readonly executable: boolean;
  };
  readonly issues: readonly string[];
}

export interface PreflightOptions {
  projectRoot?: string;
  appSupportDir?: string;
  host?: string;
  searchDirs?: readonly string[];
  requiredBinaries?: readonly string[];
  optionalBinaries?: readonly string[];
  ensureAppSupportDir?: boolean;
}

const STANDARD_SEARCH_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
] as const;

/**
 * Resolves an absolute binary path using explicit directories and `process.env.PATH`
 * without invoking a login shell or reading shell startup files.
 */
export function resolveAbsoluteBinary(
  name: string,
  searchDirs?: readonly string[],
): string | null {
  if (isAbsolute(name)) {
    try {
      const stat = statSync(name);
      if (!stat.isFile()) return null;
      accessSync(name, constants.X_OK);
      return name;
    } catch {
      return null;
    }
  }

  const envDirs = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir.length > 0 && isAbsolute(dir));
  const candidates = searchDirs
    ? [...searchDirs]
    : [
        dirname(process.execPath),
        ...STANDARD_SEARCH_DIRS,
        ...envDirs,
      ];

  for (const dir of [...new Set(candidates)]) {
    const candidate = join(dir, name);
    try {
      const stat = statSync(candidate);
      if (!stat.isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export function runPreflight(options: PreflightOptions = {}): PreflightReport {
  const projectRoot = options.projectRoot ?? process.cwd();
  const host = options.host ?? "127.0.0.1";
  const appSupportDir =
    options.appSupportDir ??
    join(homedir(), "Library", "Application Support", "Relay");
  const required = options.requiredBinaries ?? ["node", "git", "tmux"];
  const optional = options.optionalBinaries ?? ["codex", "claude", "ollama"];
  const issues: string[] = [];

  if (!isLoopbackHost(host)) {
    issues.push(
      `Refusing non-loopback host '${host}': Relay must bind to 127.0.0.1 only`,
    );
  }

  const binaries: BinaryStatus[] = [];
  for (const name of required) {
    const resolved = resolveAbsoluteBinary(name, options.searchDirs);
    binaries.push({
      name,
      required: true,
      path: resolved,
      available: resolved !== null,
    });
    if (!resolved) {
      issues.push(`Required binary '${name}' not found or not executable`);
    }
  }

  for (const name of optional) {
    const resolved = resolveAbsoluteBinary(name, options.searchDirs);
    binaries.push({
      name,
      required: false,
      path: resolved,
      available: resolved !== null,
    });
  }

  const helperPath = join(
    projectRoot,
    "node_modules",
    "node-pty",
    "prebuilds",
    `${process.platform}-${process.arch}`,
    "spawn-helper",
  );
  let helperExecutable = false;
  try {
    const stat = statSync(helperPath);
    if (stat.isFile()) {
      accessSync(helperPath, constants.X_OK);
      helperExecutable = true;
    }
  } catch {
    helperExecutable = false;
  }
  if (!helperExecutable) {
    issues.push(
      `node-pty spawn-helper is missing or not executable at ${helperPath}`,
    );
  }

  try {
    if (options.ensureAppSupportDir) {
      mkdirSync(appSupportDir, { recursive: true, mode: 0o700 });
    }
    const stat = lstatSync(appSupportDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      issues.push(`Application Support path must be a real directory: ${appSupportDir}`);
    } else {
      accessSync(appSupportDir, constants.R_OK | constants.W_OK);
    }
  } catch {
    if (options.ensureAppSupportDir) {
      issues.push(`Application Support directory is not writable: ${appSupportDir}`);
    } else {
      // Check parent directory writability when not creating the leaf yet.
      try {
        accessSync(dirname(appSupportDir), constants.W_OK);
      } catch {
        issues.push(`Cannot create Application Support directory: ${appSupportDir}`);
      }
    }
  }

  return {
    ok: issues.length === 0,
    host,
    appSupportDir,
    binaries,
    spawnHelper: {
      path: helperPath,
      executable: helperExecutable,
    },
    issues,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = runPreflight();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
