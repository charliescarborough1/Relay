import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { z } from "zod";
import { failure, workspace } from "@relay/contracts";

type Workspace = z.infer<typeof workspace>;

let tempRoot: string;

function runGit(cwd: string, args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
  ]) {
    delete env[key];
  }
  env.GIT_AUTHOR_NAME = "Relay Worktree Test";
  env.GIT_AUTHOR_EMAIL = "wt@relay.local";
  env.GIT_COMMITTER_NAME = "Relay Worktree Test";
  env.GIT_COMMITTER_EMAIL = "wt@relay.local";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env,
  }).trim();
}

function fail(
  code: Parameters<typeof failure.parse>[0],
  message: string,
): never {
  throw Object.assign(new Error(message), failure.parse({ code, message }));
}

function createWorktreeLeaseManager(
  scratchRoot: string,
  mainRepoPath: string,
  now: () => number = Date.now,
) {
  const records = new Map<string, Workspace>();
  const canonicalMain = fs.realpathSync(mainRepoPath);
  const canonicalScratch = fs.realpathSync(scratchRoot);

  return {
    records,

    acquire(opts: {
      id: string;
      projectId: string;
      branch: string;
      holder: string;
      leaseMs?: number;
    }): Workspace {
      const existing = records.get(opts.id);
      if (existing) {
        if (
          existing.writerLease &&
          existing.writerLease.holder !== opts.holder &&
          Date.parse(existing.writerLease.expiresAt) > now()
        ) {
          fail(
            "denied_scope",
            `Workspace ${opts.id} is leased to ${existing.writerLease.holder}`,
          );
        }
        const updated = workspace.parse({
          ...existing,
          revision: existing.revision + 1,
          writerLease: {
            holder: opts.holder,
            expiresAt: new Date(now() + (opts.leaseMs ?? 30_000)).toISOString(),
          },
        });
        records.set(opts.id, updated);
        return updated;
      }

      const baseCommit = runGit(canonicalMain, ["rev-parse", "HEAD"]);
      const wtPath = path.join(canonicalScratch, opts.id);
      runGit(canonicalMain, ["worktree", "add", "-b", opts.branch, wtPath, baseCommit]);

      const created = workspace.parse({
        id: opts.id,
        revision: 0,
        projectId: opts.projectId,
        baseCommit,
        branch: opts.branch,
        path: fs.realpathSync(wtPath),
        writerLease: {
          holder: opts.holder,
          expiresAt: new Date(now() + (opts.leaseMs ?? 30_000)).toISOString(),
        },
      });
      records.set(opts.id, created);
      return created;
    },

    release(id: string, holder: string): Workspace {
      const existing = records.get(id);
      if (!existing) fail("not_found", `Unknown workspace ${id}`);
      if (existing.writerLease && existing.writerLease.holder !== holder) {
        fail("denied_scope", "Only the current lease holder can release");
      }
      const updated = workspace.parse({
        ...existing,
        revision: existing.revision + 1,
        writerLease: null,
      });
      records.set(id, updated);
      return updated;
    },

    safeRemove(targetPath: string): void {
      const canonical = fs.realpathSync(targetPath);
      if (canonical === canonicalMain) {
        fail("denied_scope", "Refusing to remove main repository checkout");
      }
      if (!canonical.startsWith(canonicalScratch + path.sep)) {
        fail("denied_scope", "Refusing to remove path outside scratch root");
      }
      const status = runGit(canonical, ["status", "--porcelain=v1"]);
      if (status.length > 0) {
        fail("stale_state", "Refusing unsafe cleanup of dirty worktree");
      }
      runGit(canonicalMain, ["worktree", "remove", canonical]);
    },
  };
}

beforeEach(() => {
  tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "relay-wt-")),
  );
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("workspaces: isolates parallel worktrees from dirty main checkout and enforces single-writer leases", () => {
  const mainRepo = path.join(tempRoot, "main-repo");
  const scratchRoot = path.join(tempRoot, "scratch-wts");
  fs.mkdirSync(mainRepo, { recursive: true });
  fs.mkdirSync(scratchRoot, { recursive: true });

  runGit(mainRepo, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(mainRepo, "app.txt"), "base\n", "utf8");
  runGit(mainRepo, ["add", "app.txt"]);
  runGit(mainRepo, ["commit", "-m", "Base commit"]);

  // Dirty uncommitted edit in main checkout must NOT appear in fresh worktrees
  fs.writeFileSync(path.join(mainRepo, "app.txt"), "dirty-main\n", "utf8");

  let clock = 1_000_000;
  const manager = createWorktreeLeaseManager(scratchRoot, mainRepo, () => clock);

  const wt1 = manager.acquire({
    id: "wt-1",
    projectId: "proj-a",
    branch: "relay/wt-1",
    holder: "run-1",
    leaseMs: 5_000,
  });
  const wt2 = manager.acquire({
    id: "wt-2",
    projectId: "proj-a",
    branch: "relay/wt-2",
    holder: "run-2",
    leaseMs: 5_000,
  });

  expect(fs.readFileSync(path.join(wt1.path, "app.txt"), "utf8")).toBe("base\n");
  expect(fs.readFileSync(path.join(wt2.path, "app.txt"), "utf8")).toBe("base\n");

  // Edits in wt1 stay isolated from wt2 and mainRepo
  fs.writeFileSync(path.join(wt1.path, "feature.txt"), "from-wt1\n", "utf8");
  expect(fs.existsSync(path.join(wt2.path, "feature.txt"))).toBe(false);
  expect(fs.existsSync(path.join(mainRepo, "feature.txt"))).toBe(false);

  // Concurrent second writer on wt-1 is denied while lease is active
  expect(() =>
    manager.acquire({
      id: "wt-1",
      projectId: "proj-a",
      branch: "relay/wt-1",
      holder: "run-other",
    }),
  ).toThrow("leased to run-1");

  // Releasing or expiring allows transfer
  clock += 6_000;
  const transferred = manager.acquire({
    id: "wt-1",
    projectId: "proj-a",
    branch: "relay/wt-1",
    holder: "run-next",
  });
  expect(transferred.writerLease?.holder).toBe("run-next");
});

test("workspaces: blocks unsafe cleanup of dirty worktrees, main checkout, and out-of-root paths", () => {
  const mainRepo = path.join(tempRoot, "main-repo");
  const scratchRoot = path.join(tempRoot, "scratch-wts");
  const outsideDir = path.join(tempRoot, "outside-dir");
  fs.mkdirSync(mainRepo, { recursive: true });
  fs.mkdirSync(scratchRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  runGit(mainRepo, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(mainRepo, "README.md"), "# Main\n", "utf8");
  runGit(mainRepo, ["add", "README.md"]);
  runGit(mainRepo, ["commit", "-m", "Initial"]);

  const manager = createWorktreeLeaseManager(scratchRoot, mainRepo);
  const wt = manager.acquire({
    id: "wt-clean",
    projectId: "proj-a",
    branch: "relay/wt-clean",
    holder: "run-1",
  });

  // Main checkout & outside paths cannot be removed
  expect(() => manager.safeRemove(mainRepo)).toThrow("main repository");
  expect(() => manager.safeRemove(outsideDir)).toThrow("outside scratch root");

  // Dirty worktree cannot be removed
  fs.writeFileSync(path.join(wt.path, "uncommitted.txt"), "keep me\n", "utf8");
  expect(() => manager.safeRemove(wt.path)).toThrow("dirty worktree");
  expect(fs.existsSync(wt.path)).toBe(true);

  // Once clean, worktree removes cleanly
  fs.rmSync(path.join(wt.path, "uncommitted.txt"));
  manager.safeRemove(wt.path);
  expect(fs.existsSync(wt.path)).toBe(false);
});
