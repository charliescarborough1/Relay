import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { collectDiagnostics } from "./diagnostics.ts";
import { generateLaunchAgentPlist } from "./launchagent.ts";
import { resolveAbsoluteBinary, runPreflight } from "./preflight.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "relay-macos-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("runtime: macOS service packaging (R-24)", () => {
  test("preflight resolves absolute binaries, checks spawn-helper, and enforces loopback", () => {
    const binDir = join(root, "bin");
    const appSupport = join(root, "app-support");
    const repoRoot = join(root, "repo");
    const helperDir = join(
      repoRoot,
      "node_modules",
      "node-pty",
      "prebuilds",
      `${process.platform}-${process.arch}`,
    );
    mkdirSync(binDir, { recursive: true });
    mkdirSync(appSupport, { recursive: true, mode: 0o700 });
    mkdirSync(helperDir, { recursive: true });

    for (const name of ["node", "git", "tmux"]) {
      const p = join(binDir, name);
      writeFileSync(p, "#!/bin/sh\nexit 0\n");
      chmodSync(p, 0o755);
    }
    const helper = join(helperDir, "spawn-helper");
    writeFileSync(helper, "#!/bin/sh\nexit 0\n");
    chmodSync(helper, 0o644);

    expect(resolveAbsoluteBinary("node", [binDir])).toBe(join(binDir, "node"));

    // Non-executable spawn-helper and non-loopback host must fail preflight.
    const bad = runPreflight({
      projectRoot: repoRoot,
      appSupportDir: appSupport,
      host: "0.0.0.0",
      searchDirs: [binDir],
    });
    expect(bad.ok).toBe(false);
    expect(bad.spawnHelper.executable).toBe(false);
    expect(bad.issues.some((i) => i.includes("non-loopback"))).toBe(true);
    expect(bad.issues.some((i) => i.includes("spawn-helper"))).toBe(true);

    chmodSync(helper, 0o755);
    const good = runPreflight({
      projectRoot: repoRoot,
      appSupportDir: appSupport,
      host: "127.0.0.1",
      searchDirs: [binDir],
    });
    expect(good.ok).toBe(true);
    expect(good.issues).toEqual([]);
  });

  test("generates a valid LaunchAgent plist passing plutil -lint and rejects non-loopback/relative paths", () => {
    expect(() =>
      generateLaunchAgentPlist({
        nodePath: "/usr/local/bin/node",
        entryPath: "/opt/relay/dist/main.js",
        workingDirectory: "/opt/relay",
        appSupportDir: join(root, "data"),
        logDir: join(root, "logs"),
        host: "0.0.0.0",
      }),
    ).toThrow(/non-loopback/);

    expect(() =>
      generateLaunchAgentPlist({
        nodePath: "node",
        entryPath: "/opt/relay/dist/main.js",
        workingDirectory: "/opt/relay",
        appSupportDir: join(root, "data"),
        logDir: join(root, "logs"),
      }),
    ).toThrow(/absolute path/);

    const plist = generateLaunchAgentPlist({
      nodePath: "/opt/homebrew/bin/node",
      entryPath: "/opt/relay/dist/apps/server/src/bootstrap/main.js",
      workingDirectory: "/opt/relay",
      appSupportDir: join(root, "data"),
      logDir: join(root, "logs"),
      host: "127.0.0.1",
      port: 4173,
    });

    const plistFile = join(root, "com.relay.local.plist");
    writeFileSync(plistFile, plist);
    expect(plist).toContain("<string>127.0.0.1</string>");
    expect(plist).toContain("<string>/opt/homebrew/bin/node</string>");

    if (process.platform === "darwin") {
      const lint = execFileSync("plutil", ["-lint", plistFile], {
        encoding: "utf8",
      });
      expect(lint).toContain("OK");
    }
  });

  test("uninstall.sh removes only plist/logs and leaves Application Support data and user repos untouched", () => {
    const launchAgents = join(root, "LaunchAgents");
    const logDir = join(root, "Logs");
    const appSupport = join(root, "AppSupport");
    const userRepo = join(root, "user-repo");
    mkdirSync(launchAgents, { recursive: true });
    mkdirSync(logDir, { recursive: true });
    mkdirSync(appSupport, { recursive: true });
    mkdirSync(userRepo, { recursive: true });

    const plistPath = join(launchAgents, "com.relay.local.plist");
    const dbFile = join(appSupport, "relay.sqlite");
    const repoFile = join(userRepo, "README.md");
    const stdoutLog = join(logDir, "relay.stdout.log");
    writeFileSync(plistPath, "<plist/>");
    writeFileSync(dbFile, "sqlite-data");
    writeFileSync(repoFile, "keep-me");
    writeFileSync(stdoutLog, "log-line");

    execFileSync("bash", [join(process.cwd(), "ops/macos/uninstall.sh")], {
      env: {
        ...process.env,
        RELAY_DRY_RUN: "1",
        RELAY_PLIST_PATH: plistPath,
        RELAY_LOG_DIR: logDir,
        RELAY_DATA_DIR: appSupport,
      },
      encoding: "utf8",
    });

    expect(existsSync(plistPath)).toBe(false);
    expect(existsSync(stdoutLog)).toBe(false);
    expect(readFileSync(dbFile, "utf8")).toBe("sqlite-data");
    expect(readFileSync(repoFile, "utf8")).toBe("keep-me");
  });

  test("diagnostics checks SQLite integrity, sockets, worktrees, and rejects non-loopback probes", async () => {
    const appSupport = join(root, "app");
    const sockets = join(appSupport, "sockets");
    const worktrees = join(appSupport, "worktrees");
    mkdirSync(sockets, { recursive: true });
    mkdirSync(join(worktrees, "wt-1"), { recursive: true });

    const dbPath = join(appSupport, "relay.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY);");
    db.close();
    chmodSync(dbPath, 0o600);

    const report = await collectDiagnostics({
      appSupportDir: appSupport,
      socketDir: sockets,
      worktreesRoot: worktrees,
    });
    expect(report.ok).toBe(true);
    expect(report.database.exists).toBe(true);
    expect(report.database.integrityOk).toBe(true);
    expect(report.database.mode).toBe("0600");
    expect(report.worktrees.entries).toBe(1);

    await expect(
      collectDiagnostics({
        appSupportDir: appSupport,
        healthUrl: "http://192.168.1.50:4173/api/v1/health",
      }),
    ).rejects.toThrow(/non-loopback/);
  });
});
