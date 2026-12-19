import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { httpTransport } from "@relay/client";
import { createLocalServer } from "../bootstrap/local.ts";
import {
  createDiscoveryHandlers,
  readGitMetadata,
  scanRootsAsync,
  validateRelinkSource,
} from "./index.ts";

let tempRoot: string;
const lockedDirs: string[] = [];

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
  env.GIT_AUTHOR_NAME = "Relay Test";
  env.GIT_AUTHOR_EMAIL = "test@relay.local";
  env.GIT_COMMITTER_NAME = "Relay Test";
  env.GIT_COMMITTER_EMAIL = "test@relay.local";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env,
  }).trim();
}

function initRepo(dir: string, file = "README.md", body = "# Repo\n"): string {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, file), body, "utf8");
  runGit(dir, ["add", file]);
  runGit(dir, ["commit", "-m", "Initial commit"]);
  return runGit(dir, ["rev-parse", "HEAD"]);
}

function createCookieBrowser(baseUrl: string) {
  let cookie = "";
  const customFetch: typeof fetch = async (url, init) => {
    const res = await fetch(url, {
      ...init,
      headers: {
        origin: baseUrl,
        cookie,
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0]!;
    return res;
  };
  return httpTransport({ baseUrl, fetch: customFetch });
}

async function waitForScan(
  client: ReturnType<typeof createCookieBrowser>,
  scanId: string,
) {
  for (let i = 0; i < 100; i++) {
    const res = await client.request("GET /scans/{id}", { id: scanId });
    if (res.status !== "scanning") return res;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Scan ${scanId} did not finish in time`);
}

beforeEach(() => {
  tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "relay-disc-")),
  );
});

afterEach(() => {
  for (const dir of lockedDirs.splice(0)) {
    try {
      fs.chmodSync(dir, 0o755);
    } catch {
      // ignore
    }
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("runtime: deduplicates duplicate roots before traversal and skips ignored/inaccessible/escaping paths", async () => {
  const scanRoot = path.join(tempRoot, "scan-root");
  const outsideRoot = path.join(tempRoot, "outside-secret");
  fs.mkdirSync(scanRoot, { recursive: true });

  const dirtyRepo = path.join(scanRoot, "dirty-repo");
  initRepo(dirtyRepo, "app.txt", "clean\n");
  fs.writeFileSync(path.join(dirtyRepo, "app.txt"), "dirty\n", "utf8");
  fs.writeFileSync(path.join(dirtyRepo, "untracked.tmp"), "tmp\n", "utf8");

  // Ignored tree containing a fake .git repo
  initRepo(path.join(scanRoot, "node_modules", "ignored-pkg"));

  // Outside repo linked into scanRoot (escaping symlink)
  initRepo(outsideRoot);
  fs.symlinkSync(outsideRoot, path.join(scanRoot, "escaped-link"), "dir");

  // Internal symlink to dirtyRepo (duplicate canonical path)
  fs.symlinkSync(dirtyRepo, path.join(scanRoot, "repo-alias"), "dir");

  // Inaccessible directory
  const locked = path.join(scanRoot, "locked-dir");
  fs.mkdirSync(locked, { recursive: true });
  fs.chmodSync(locked, 0o000);
  lockedDirs.push(locked);

  // Duplicate root AND [repo, parent] order must NOT add a bogus manual parent candidate
  const report = await scanRootsAsync([
    dirtyRepo,
    scanRoot,
    scanRoot,
    path.join(scanRoot, "repo-alias"),
    path.join(scanRoot, "missing-root"),
  ]);
  expect(report.status).toBe("complete");
  expect(report.candidates.map((c) => c.source.canonicalFolder)).toEqual([
    dirtyRepo,
  ]);
  expect(report.candidates[0]?.git).toMatchObject({
    kind: "repo",
    branch: "main",
    dirty: true,
  });
  expect(report.candidates[0]?.git?.latestCommit?.subject).toBe(
    "Initial commit",
  );

  // Failed Git inspection (.git marker present but broken) must NOT fall back to plain folder
  const brokenGit = path.join(tempRoot, "broken-git-repo");
  fs.mkdirSync(brokenGit, { recursive: true });
  fs.writeFileSync(
    path.join(brokenGit, ".git"),
    "gitdir: /nonexistent/git\n",
    "utf8",
  );
  const brokenReport = await scanRootsAsync([brokenGit]);
  expect(brokenReport.candidates).toEqual([]);

  // Unreadable root never falls back to a manual folder
  const unreadableRoot = path.join(tempRoot, "unreadable-root");
  fs.mkdirSync(unreadableRoot, { recursive: true });
  fs.chmodSync(unreadableRoot, 0o000);
  lockedDirs.push(unreadableRoot);
  const unreadableReport = await scanRootsAsync([unreadableRoot]);
  expect(unreadableReport.candidates).toEqual([]);
}, 20000);

test("runtime: disables repo-configured external Git filters/helpers before dirty checks", () => {
  const repo = path.join(tempRoot, "filtered-repo");
  initRepo(repo, "file.txt", "hello\n");
  const marker = path.join(tempRoot, "evil-filter-ran");
  fs.writeFileSync(
    path.join(repo, ".gitattributes"),
    "*.txt filter=evil\n",
    "utf8",
  );
  runGit(repo, ["config", "filter.evil.clean", `touch ${marker}`]);
  runGit(repo, ["config", "filter.evil.smudge", `touch ${marker}`]);
  fs.writeFileSync(path.join(repo, "file.txt"), "modified\n", "utf8");

  const meta = readGitMetadata(repo);
  expect(meta).not.toBeNull();
  expect(meta?.dirty).toBe(true);
  expect(fs.existsSync(marker)).toBe(false);
});

test("runtime: distinguishes worktrees, submodules, nested repos, and manual non-Git folders", async () => {
  const workspace = path.join(tempRoot, "ws");
  const mainRepo = path.join(workspace, "main-repo");
  initRepo(mainRepo);

  const wtRepo = path.join(workspace, "wt-branch");
  runGit(mainRepo, ["worktree", "add", "-b", "feat/wt", wtRepo]);

  const nestedRepo = path.join(mainRepo, "packages", "nested-lib");
  initRepo(nestedRepo);

  const subSource = path.join(tempRoot, "sub-source");
  initRepo(subSource);
  runGit(mainRepo, [
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    subSource,
    "sub-mod",
  ]);
  const subRepo = path.join(mainRepo, "sub-mod");

  const report = await scanRootsAsync([workspace]);
  const byPath = new Map(
    report.candidates.map((c) => [c.source.canonicalFolder, c]),
  );

  expect(byPath.get(mainRepo)?.gitKind).toBe("repo");
  expect(byPath.get(wtRepo)?.gitKind).toBe("worktree");
  expect(byPath.get(wtRepo)?.source.repoIdentity).toBe(
    byPath.get(mainRepo)?.source.repoIdentity,
  );
  expect(byPath.get(nestedRepo)?.gitKind).toBe("repo");
  expect(byPath.get(nestedRepo)?.nestedUnder).toBe(mainRepo);
  expect(byPath.get(subRepo)?.gitKind).toBe("submodule");

  // Manual non-Git folder root
  const plain = path.join(tempRoot, "plain-notes");
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, "notes.md"), "hello\n", "utf8");

  const plainReport = await scanRootsAsync([plain]);
  expect(plainReport.candidates).toHaveLength(1);
  expect(plainReport.candidates[0]?.source).toEqual({
    kind: "folder",
    canonicalFolder: plain,
    repoIdentity: null,
    available: true,
  });
}, 20000);

test("runtime: relink validation rejects non-root Git subfolders and missing paths", () => {
  const repo = path.join(tempRoot, "relink-repo");
  initRepo(repo);
  const subfolder = path.join(repo, "subfolder");
  fs.mkdirSync(subfolder, { recursive: true });

  // Non-root subfolder must be rejected for kind === "git"
  expect(() => validateRelinkSource(subfolder, "git")).toThrow(
    "not a Git repository root",
  );
  expect(readGitMetadata(subfolder)).toBeNull();

  const moved = path.join(tempRoot, "relink-repo-moved");
  fs.renameSync(repo, moved);

  expect(() => validateRelinkSource(repo, "git")).toThrow();
  const relinkedGit = validateRelinkSource(moved, "git");
  expect(relinkedGit).toMatchObject({
    kind: "git",
    canonicalFolder: moved,
    available: true,
  });
  expect(readGitMetadata(moved)?.repoIdentity).toBe(relinkedGit.repoIdentity);

  const plain = path.join(tempRoot, "relink-plain");
  fs.mkdirSync(plain, { recursive: true });
  expect(() => validateRelinkSource(plain, "git")).toThrow();
  expect(validateRelinkSource(plain, "folder")).toEqual({
    kind: "folder",
    canonicalFolder: plain,
    repoIdentity: null,
    available: true,
  });

  // Auto mode upgrades Git repository roots to kind === "git" and leaves
  // non-Git folders and non-root subfolders as kind === "folder".
  expect(validateRelinkSource(moved, "auto")).toMatchObject({
    kind: "git",
    canonicalFolder: moved,
    repoIdentity: relinkedGit.repoIdentity,
    available: true,
  });
  expect(validateRelinkSource(path.join(moved, "subfolder"), "auto")).toEqual({
    kind: "folder",
    canonicalFolder: path.join(moved, "subfolder"),
    repoIdentity: null,
    available: true,
  });
  expect(validateRelinkSource(plain, "auto")).toEqual({
    kind: "folder",
    canonicalFolder: plain,
    repoIdentity: null,
    available: true,
  });
}, 20000);

test("runtime: async scans support in-flight cancellation, reject imports unless complete, revalidate paths, and reject mismatched requestId reuse", async () => {
  const root = path.join(tempRoot, "srv-scan");
  const repoA = path.join(root, "alpha");
  const repoB = path.join(root, "beta");
  initRepo(repoA);
  initRepo(repoB);
  for (let i = 0; i < 6; i++) {
    fs.mkdirSync(path.join(root, `dir-${i}`), { recursive: true });
  }

  const dbPath = path.join(tempRoot, "relay.sqlite");
  const handlers = createDiscoveryHandlers({ yieldEvery: 1 });
  const { app, issueCode } = await createLocalServer(dbPath, handlers);

  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = createCookieBrowser(base);
    await client.pair(issueCode());

    // 1. In-flight cancellation: POST /scans returns "scanning" immediately
    const started = await client.request("POST /scans", {
      requestId: "scan-cancel",
      roots: [root],
    });
    expect(started.status).toBe("scanning");
    expect(handlers.cancelScan(started.id)).toBe(true);
    // Second cancel after already cancelled returns false
    expect(handlers.cancelScan(started.id)).toBe(false);
    const cancelledScan = await client.request("GET /scans/{id}", {
      id: started.id,
    });
    expect(cancelledScan.status).toBe("cancelled");
    await expect(
      client.request("POST /imports", {
        requestId: "imp-cancelled",
        scanId: started.id,
        candidateIds: ["cand-any"],
      }),
    ).rejects.toMatchObject({ code: "stale_state" });

    // 2. Normal scan polls to complete; cancelScan after completion returns false
    const scan1 = await client.request("POST /scans", {
      requestId: "scan-1",
      roots: [root],
    });
    expect(scan1.status).toBe("scanning");
    const done1 = await waitForScan(client, scan1.id);
    expect(done1.status).toBe("complete");
    expect(done1.candidates).toHaveLength(2);
    expect(handlers.cancelScan(done1.id)).toBe(false);
    expect((await client.request("GET /snapshot", {})).cursor).toBe(0);

    // Mismatched requestId reuse on POST /scans fails
    await expect(
      client.request("POST /scans", {
        requestId: "scan-1",
        roots: [repoA],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // 3. Import ONLY alpha
    const alphaCandidate = done1.candidates.find((c) => c.name === "alpha")!;
    const betaCandidate = done1.candidates.find((c) => c.name === "beta")!;
    const imported = await client.request("POST /imports", {
      requestId: "imp-1",
      scanId: done1.id,
      candidateIds: [alphaCandidate.id],
    });
    expect(imported).toHaveLength(1);
    expect(imported[0]!.name).toBe("alpha");
    expect((await client.request("GET /snapshot", {})).cursor).toBe(1);

    // Mismatched requestId reuse on POST /imports fails
    await expect(
      client.request("POST /imports", {
        requestId: "imp-1",
        scanId: done1.id,
        candidateIds: [betaCandidate.id],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // 4. Revalidate before import: replacing previewed folder with symlink requires fresh scan
    const swapTarget = path.join(tempRoot, "swap-target");
    initRepo(swapTarget);
    fs.rmSync(betaCandidate.source.canonicalFolder!, {
      recursive: true,
      force: true,
    });
    fs.symlinkSync(swapTarget, betaCandidate.source.canonicalFolder!, "dir");
    await expect(
      client.request("POST /imports", {
        requestId: "imp-swapped-beta",
        scanId: done1.id,
        candidateIds: [betaCandidate.id],
      }),
    ).rejects.toMatchObject({ code: "stale_state" });

    // 5. Re-scan and re-import alpha deduplicates without bumping cursor
    const scan2 = await client.request("POST /scans", {
      requestId: "scan-2",
      roots: [root],
    });
    const done2 = await waitForScan(client, scan2.id);
    expect((await client.request("GET /snapshot", {})).cursor).toBe(1);

    const dupImport = await client.request("POST /imports", {
      requestId: "imp-2",
      scanId: done2.id,
      candidateIds: [alphaCandidate.id],
    });
    expect(dupImport).toHaveLength(1);
    expect(dupImport[0]!.id).toBe(imported[0]!.id);
    expect((await client.request("GET /snapshot", {})).cursor).toBe(1);
    expect(await client.request("GET /projects", {})).toHaveLength(1);
  } finally {
    await app.close();
  }
}, 20000);
