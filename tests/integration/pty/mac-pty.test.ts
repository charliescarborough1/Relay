import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const SPAWN_HELPER = path.join(
  REPO_ROOT,
  "node_modules/node-pty/prebuilds",
  `${process.platform}-${process.arch}`,
  "spawn-helper",
);

function hasTmux(): boolean {
  try {
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function isHelperExecutable(): boolean {
  try {
    fs.accessSync(SPAWN_HELPER, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const canRunMacPty =
  process.platform === "darwin" &&
  process.env.RELAY_RUN_MAC_PTY === "1" &&
  hasTmux() &&
  isHelperExecutable();

/**
 * Mac-only live PTY + private tmux socket gate job.
 * Opt-in via RELAY_RUN_MAC_PTY=1 on macOS with tmux and executable node-pty spawn-helper;
 * otherwise explicitly skipped as [PENDING MAC GATE] so it is never reported as passed.
 */
test.runIf(canRunMacPty)(
  "pty: [MAC-ONLY] private tmux + node-pty detach, reattach, resize, UTF-8, and cleanup",
  () => {
    const out = execFileSync(
      path.join(REPO_ROOT, "node_modules/.bin/tsx"),
      [path.join(REPO_ROOT, "experiments/pty/prove.ts")],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 20_000 },
    );
    expect(out).toContain("Detached with zero clients and reattached");
    expect(out).toContain("café 雪 ✓");
    expect(out).toContain("Removed the private Unix socket and temporary workspace");
  },
  25_000,
);
