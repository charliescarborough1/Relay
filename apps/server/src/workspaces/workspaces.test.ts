import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migrations } from "../bootstrap/registry.ts";
import { StoreError } from "../store/errors.ts";
import { openStore, type Store } from "../store/index.ts";
import {
  createWorkspaceManager,
  NON_GIT_SENTINEL,
} from "./index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      LANG: "C",
      GIT_AUTHOR_NAME: "Relay Test",
      GIT_AUTHOR_EMAIL: "relay-test@example.invalid",
      GIT_COMMITTER_NAME: "Relay Test",
      GIT_COMMITTER_EMAIL: "relay-test@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function initRepo(dir: string, withInitialCommit = true): string {
  git(dir, ["init", "-b", "main"]);
  if (!withInitialCommit) return "";
  fs.writeFileSync(path.join(dir, "README.md"), "# Test Repo\ninitial\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "Initial commit"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function addGitProject(store: Store, repoDir: string, name = "Sample Repo") {
  const commonDir = fs.realpathSync(
    path.resolve(repoDir, git(repoDir, ["rev-parse", "--git-common-dir"])),
  );
  return store.request("user", "POST /projects", {
    requestId: `proj-${Math.random().toString(36).slice(2)}`,
    name,
    source: {
      kind: "git",
      canonicalFolder: repoDir,
      repoIdentity: commonDir,
      available: true,
    },
  });
}

function addNonGitProject(store: Store, folderDir: string, name = "Notes") {
  return store.request("user", "POST /projects", {
    requestId: `proj-${Math.random().toString(36).slice(2)}`,
    name,
    source: {
      kind: "folder",
      canonicalFolder: folderDir,
      repoIdentity: null,
      available: true,
    },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R-10 workspace isolation", () => {
  it("gives two Git writers separate worktrees, unique branches, exact base commits, and leaves dirty source edits untouched", () => {
    const root = makeTempDir("relay-r10-");
    const repoDir = path.join(root, "repo");
    const worktreesRoot = path.join(root, "worktrees");
    fs.mkdirSync(repoDir);
    const baseSha = initRepo(repoDir);

    // Create uncommitted edits and an untracked file in the source checkout.
    fs.writeFileSync(
      path.join(repoDir, "README.md"),
      "# Test Repo\nlocal uncommitted edit\n",
    );
    fs.writeFileSync(path.join(repoDir, "scratch.txt"), "do not touch\n");

    const store = openStore(":memory:", { migrations });
    const project = addGitProject(store, repoDir);
    const manager = createWorkspaceManager({ store, worktreesRoot });

    const first = manager.allocate("user", {
      requestId: "alloc-1",
      projectId: project.id,
      holder: "writer-a",
    });
    const second = manager.allocate("user", {
      requestId: "alloc-2",
      projectId: project.id,
      holder: "writer-b",
    });

    // Separate worktrees and unique branches at the exact base commit.
    expect(first.workspace.id).not.toBe(second.workspace.id);
    expect(first.workspace.path).not.toBe(second.workspace.path);
    expect(first.workspace.branch).not.toBe(second.workspace.branch);
    expect(first.workspace.baseCommit).toBe(baseSha);
    expect(second.workspace.baseCommit).toBe(baseSha);
    expect(first.workspace.writerLease?.holder).toBe("writer-a");
    expect(second.workspace.writerLease?.holder).toBe("writer-b");

    // Explicitly distinguishes file conflict prevention from OS sandboxing.
    expect(first.isolation.kind).toBe("git-worktree");
    expect(first.isolation.conflictPrevention).toBe("separate-worktree");
    expect(first.isolation.sandboxed).toBe(false);
    expect(first.isolation.processPrivileges).toBe("local-user");

    // Dirty source was detected, reported, and left completely untouched.
    expect(first.sourceDirty).toBe(true);
    expect(first.sourceDirtyFiles).toEqual(
      expect.arrayContaining(["README.md", "scratch.txt"]),
    );
    expect(first.guidance).toContain("untouched");
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe(
      "# Test Repo\nlocal uncommitted edit\n",
    );
    expect(fs.readFileSync(path.join(repoDir, "scratch.txt"), "utf8")).toBe(
      "do not touch\n",
    );

    // Worktrees start cleanly from baseCommit without source dirty edits.
    expect(
      fs.readFileSync(path.join(first.workspace.path, "README.md"), "utf8"),
    ).toBe("# Test Repo\ninitial\n");
    expect(fs.existsSync(path.join(first.workspace.path, "scratch.txt"))).toBe(
      false,
    );

    // Duplicate requestId is idempotent and does not allocate a third worktree.
    const replay = manager.allocate("user", {
      requestId: "alloc-1",
      projectId: project.id,
      holder: "writer-a",
    });
    expect(replay.workspace.id).toBe(first.workspace.id);
    expect(manager.list(project.id)).toHaveLength(2);

    store.close();
  });

  it("blocks a second non-Git writer, allows read-only access, and unblocks after lease release or expiry", () => {
    const root = makeTempDir("relay-r10-nongit-");
    const folderDir = path.join(root, "plain-folder");
    const worktreesRoot = path.join(root, "worktrees");
    fs.mkdirSync(folderDir);
    fs.writeFileSync(path.join(folderDir, "notes.txt"), "hello\n");

    let clock = Date.parse("2026-12-14T06:00:00.000Z");
    const store = openStore(":memory:", { migrations, now: () => clock });
    const project = addNonGitProject(store, folderDir);
    const manager = createWorkspaceManager({
      store,
      worktreesRoot,
      now: () => clock,
      leaseTtlMs: 60_000,
    });

    const first = manager.allocate("user", {
      requestId: "ng-1",
      projectId: project.id,
      holder: "writer-a",
      mode: "write",
    });
    expect(first.workspace.baseCommit).toBe(NON_GIT_SENTINEL);
    expect(first.workspace.branch).toBe(NON_GIT_SENTINEL);
    expect(first.isolation.kind).toBe("non-git-shared");
    expect(first.isolation.sandboxed).toBe(false);

    // Second writer is blocked while first lease is active.
    expect(() =>
      manager.allocate("user", {
        requestId: "ng-2",
        projectId: project.id,
        holder: "writer-b",
        mode: "write",
      }),
    ).toThrow(StoreError);

    // Read-only allocation does not conflict with active writer.
    const reader = manager.allocate("user", {
      requestId: "ng-read",
      projectId: project.id,
      holder: "reader-1",
      mode: "read",
    });
    expect(reader.workspace.writerLease).toBeNull();

    // Another holder cannot release writer-a's active lease.
    expect(() =>
      manager.releaseLease("user", {
        requestId: "ng-bad-release",
        workspaceId: first.workspace.id,
        holder: "writer-b",
      }),
    ).toThrow(StoreError);

    // Releasing the lease unblocks writer-b.
    manager.releaseLease("user", {
      requestId: "ng-release",
      workspaceId: first.workspace.id,
      holder: "writer-a",
    });
    const second = manager.allocate("user", {
      requestId: "ng-3",
      projectId: project.id,
      holder: "writer-b",
      mode: "write",
    });
    expect(second.workspace.writerLease?.holder).toBe("writer-b");

    // Expiry also unblocks a new writer.
    clock += 120_000;
    const third = manager.allocate("user", {
      requestId: "ng-4",
      projectId: project.id,
      holder: "writer-c",
      mode: "write",
    });
    expect(third.workspace.writerLease?.holder).toBe("writer-c");

    // Non-Git diff reports unavailable safely.
    const nonGitDiff = manager.diff(third.workspace.id);
    expect(nonGitDiff.available).toBe(false);
    expect(nonGitDiff.kind).toBe("non-git");
    expect(nonGitDiff.guidance).toContain("unavailable");

    // Cleaning up a released non-Git workspace never deletes the user folder.
    const cleanupRes = manager.cleanup("user", {
      requestId: "ng-clean-first",
      workspaceId: first.workspace.id,
    });
    expect(cleanupRes.cleaned).toBe(true);
    expect(fs.existsSync(path.join(folderDir, "notes.txt"))).toBe(true);

    store.close();
  });

  it("tracks workspaces across restarts, retains dirty abandoned worktrees, and removes clean worktrees explicitly", () => {
    const root = makeTempDir("relay-r10-restart-");
    const dbPath = path.join(root, "relay.sqlite");
    const repoDir = path.join(root, "repo");
    const worktreesRoot = path.join(root, "worktrees");
    fs.mkdirSync(repoDir);
    initRepo(repoDir);

    let clock = Date.parse("2026-12-14T06:00:00.000Z");
    const store1 = openStore(dbPath, { migrations, now: () => clock });
    const project = addGitProject(store1, repoDir);
    const manager1 = createWorkspaceManager({
      store: store1,
      worktreesRoot,
      now: () => clock,
      leaseTtlMs: 30_000,
    });

    const dirtyWs = manager1.allocate("user", {
      requestId: "r-dirty",
      projectId: project.id,
      holder: "writer-dirty",
    });
    const cleanWs = manager1.allocate("user", {
      requestId: "r-clean",
      projectId: project.id,
      holder: "writer-clean",
    });

    // Make dirtyWs dirty (modified + untracked) and inspect reviewable diff.
    fs.writeFileSync(
      path.join(dirtyWs.workspace.path, "README.md"),
      "# Test Repo\nupdated in worktree\n",
    );
    fs.writeFileSync(
      path.join(dirtyWs.workspace.path, "new-file.ts"),
      "export const ok = true;\n",
    );

    const diff = manager1.diff(dirtyWs.workspace.id);
    expect(diff.available).toBe(true);
    expect(diff.baseCommit).toBe(dirtyWs.workspace.baseCommit);
    expect(diff.diff).toContain("updated in worktree");
    expect(diff.files).toEqual(
      expect.arrayContaining([
        { path: "README.md", status: "modified" },
        { path: "new-file.ts", status: "untracked" },
      ]),
    );
    expect(diff.contentHash).toMatch(/^[a-f0-9]{64}$/);

    // Active lease refuses cleanup.
    expect(() =>
      manager1.cleanup("user", {
        requestId: "clean-while-active",
        workspaceId: cleanWs.workspace.id,
      }),
    ).toThrow(StoreError);

    // Simulate service restart after leases expire.
    store1.close();
    clock += 60_000;

    const store2 = openStore(dbPath, { migrations, now: () => clock });
    const manager2 = createWorkspaceManager({
      store: store2,
      worktreesRoot,
      now: () => clock,
    });

    const reconciled = manager2.reconcile();
    expect(reconciled).toHaveLength(2);
    const recDirty = reconciled.find(
      (r) => r.workspace.id === dirtyWs.workspace.id,
    )!;
    const recClean = reconciled.find(
      (r) => r.workspace.id === cleanWs.workspace.id,
    )!;
    expect(recDirty.abandoned).toBe(true);
    expect(recDirty.retainedDirty).toBe(true);
    expect(recDirty.dirtyFiles).toEqual(
      expect.arrayContaining(["README.md", "new-file.ts"]),
    );
    expect(recClean.abandoned).toBe(true);
    expect(recClean.retainedDirty).toBe(false);

    // Explicit cleanup retains the dirty abandoned worktree!
    const dirtyCleanup = manager2.cleanup("user", {
      requestId: "cleanup-dirty",
      workspaceId: dirtyWs.workspace.id,
    });
    expect(dirtyCleanup.cleaned).toBe(false);
    expect(dirtyCleanup.retained).toBe(true);
    expect(dirtyCleanup.reason).toBe("dirty_worktree");
    expect(fs.existsSync(dirtyWs.workspace.path)).toBe(true);
    expect(manager2.get(dirtyWs.workspace.id)).toBeDefined();

    // Explicit cleanup removes the clean abandoned worktree and its branch.
    const cleanCleanup = manager2.cleanup("user", {
      requestId: "cleanup-clean",
      workspaceId: cleanWs.workspace.id,
    });
    expect(cleanCleanup.cleaned).toBe(true);
    expect(cleanCleanup.retained).toBe(false);
    expect(cleanCleanup.reason).toBe("clean_worktree_removed");
    expect(fs.existsSync(cleanWs.workspace.path)).toBe(false);
    expect(manager2.get(cleanWs.workspace.id)).toBeUndefined();

    store2.close();
  }, 15_000);

  it("gives safe guidance for unborn repositories, missing branches, and cross-project verification", () => {
    const root = makeTempDir("relay-r10-edge-");
    const unbornDir = path.join(root, "unborn");
    const normalDir = path.join(root, "normal");
    const worktreesRoot = path.join(root, "worktrees");
    fs.mkdirSync(unbornDir);
    fs.mkdirSync(normalDir);

    initRepo(unbornDir, false);
    initRepo(normalDir, true);

    const store = openStore(":memory:", { migrations });
    const unbornProject = addGitProject(store, unbornDir, "Unborn");
    const normalProject = addGitProject(store, normalDir, "Normal");
    const manager = createWorkspaceManager({ store, worktreesRoot });

    // Unborn repository gets safe guidance.
    expect(() =>
      manager.allocate("user", {
        requestId: "unborn-1",
        projectId: unbornProject.id,
        holder: "writer-a",
      }),
    ).toThrow(/unborn HEAD|initial commit/i);

    // Missing requested branch gets safe guidance.
    expect(() =>
      manager.allocate("user", {
        requestId: "missing-branch-1",
        projectId: normalProject.id,
        holder: "writer-a",
        baseRef: "does-not-exist",
      }),
    ).toThrow(/does-not-exist.*does not exist/i);

    // Valid allocation verifies for its own project and rejects another project.
    const allocated = manager.allocate("user", {
      requestId: "ok-1",
      projectId: normalProject.id,
      holder: "writer-a",
    });
    const verified = manager.verifyWorkspace(
      allocated.workspace.id,
      normalProject.id,
    );
    expect(verified.cwd).toBe(allocated.workspace.path);
    expect(() =>
      manager.verifyWorkspace(allocated.workspace.id, unbornProject.id),
    ).toThrow(StoreError);

    store.close();
  });

  it("auto-upgrades a folder-linked Git repository to git and allocates separate worktrees for concurrent writers", () => {
    const root = makeTempDir("relay-r10-auto-git-");
    const repoDir = path.join(root, "repo");
    const worktreesRoot = path.join(root, "worktrees");
    fs.mkdirSync(repoDir);
    const baseSha = initRepo(repoDir);

    const store = openStore(":memory:", { migrations });
    // Simulate a project linked via UI before Git auto-detection existed.
    const project = addNonGitProject(store, repoDir, "Folder-linked Git Repo");
    expect(project.source.kind).toBe("folder");

    const manager = createWorkspaceManager({ store, worktreesRoot });

    const first = manager.allocate("user", {
      requestId: "auto-git-1",
      projectId: project.id,
      holder: "role-a:agy",
    });
    const second = manager.allocate("user", {
      requestId: "auto-git-2",
      projectId: project.id,
      holder: "role-b:agy",
    });

    expect(first.isolation.kind).toBe("git-worktree");
    expect(second.isolation.kind).toBe("git-worktree");
    expect(first.workspace.baseCommit).toBe(baseSha);
    expect(second.workspace.baseCommit).toBe(baseSha);
    expect(first.workspace.path).not.toBe(second.workspace.path);
    expect(first.workspace.branch).not.toBe(second.workspace.branch);

    const upgraded = manager.getProject(project.id);
    expect(upgraded.source.kind).toBe("git");
    expect(upgraded.source.repoIdentity).toBeTruthy();

    store.close();
  });
});
