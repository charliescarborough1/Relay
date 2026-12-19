import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;

function buildSafeGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    LANG: "C",
    GIT_CONFIG_COUNT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

const SAFE_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "gc.auto=0",
  "-c",
  "submodule.recurse=false",
  "-c",
  "protocol.allow=never",
  "-c",
  "diff.external=",
] as const;

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; maxBuffer?: number; readOnly?: boolean } = {},
): GitResult {
  const prefix = options.readOnly
    ? ["--no-optional-locks", ...SAFE_GIT_FLAGS]
    : [...SAFE_GIT_FLAGS];
  try {
    const stdout = execFileSync("git", [...prefix, ...args], {
      cwd,
      encoding: "utf8",
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
      env: buildSafeGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    const err = error as { stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      ok: false,
      stdout: err.stdout ? String(err.stdout) : "",
      stderr: err.stderr ? String(err.stderr) : "",
    };
  }
}

function findRepoHelperOverrides(cwd: string): string[] {
  const res = runGit(
    cwd,
    ["config", "--includes", "--null", "--name-only", "--list"],
    { readOnly: true },
  );
  if (!res.ok) return [];
  const helper =
    /^(filter\..*\.(clean|smudge|process|required)|diff\..*\.(textconv|command)|diff\.external)$/i;
  const overrides: string[] = [];
  for (const key of new Set(
    res.stdout.split("\0").filter((k) => helper.test(k)),
  )) {
    overrides.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
  }
  return overrides;
}

export function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

export function parsePorcelainFiles(porcelain: string): string[] {
  const files: string[] = [];
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // Porcelain v1 format: XY <path> (3-char prefix)
    const entry = line.slice(3).trim();
    if (entry) files.push(entry);
  }
  return files;
}

export type RepoInspection =
  | {
      readonly ok: true;
      readonly canonicalRoot: string;
      readonly baseCommit: string;
      readonly currentBranch: string | null;
      readonly dirty: boolean;
      readonly dirtyFiles: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason:
        | "not_git_repo"
        | "unborn_repository"
        | "missing_branch"
        | "invalid_ref";
      readonly guidance: string;
    };

/**
 * Read-only inspection of a Git repository before allocating a worktree.
 * Never mutates the working tree, index, or refs.
 */
export function inspectGitRepo(
  repoPath: string,
  baseRef?: string,
): RepoInspection {
  const canonicalRoot = safeRealpath(repoPath);
  if (!canonicalRoot || !fs.existsSync(path.join(canonicalRoot, ".git"))) {
    return {
      ok: false,
      reason: "not_git_repo",
      guidance:
        "Project folder is not a valid Git repository. Relink the folder or track it as a non-Git folder.",
    };
  }

  const overrides = findRepoHelperOverrides(canonicalRoot);
  const top = runGit(
    canonicalRoot,
    [...overrides, "rev-parse", "--show-toplevel"],
    { readOnly: true },
  );
  if (!top.ok || safeRealpath(top.stdout.trim()) !== canonicalRoot) {
    return {
      ok: false,
      reason: "not_git_repo",
      guidance:
        "Project folder is not the root of a Git repository. Link the repository root before allocating a worktree.",
    };
  }

  const headCheck = runGit(
    canonicalRoot,
    [...overrides, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    { readOnly: true },
  );
  if (!headCheck.ok || !headCheck.stdout.trim()) {
    return {
      ok: false,
      reason: "unborn_repository",
      guidance:
        "Repository has no commits yet (unborn HEAD). Create an initial commit in the source repository before allocating an isolated Git worktree.",
    };
  }

  let baseCommit = headCheck.stdout.trim();
  if (baseRef !== undefined) {
    const trimmed = baseRef.trim();
    if (!trimmed || trimmed.startsWith("-")) {
      return {
        ok: false,
        reason: "invalid_ref",
        guidance: `Invalid base ref "${baseRef}". Provide a valid local branch name or commit SHA, or omit baseRef to use HEAD.`,
      };
    }
    const refCheck = runGit(
      canonicalRoot,
      [
        ...overrides,
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${trimmed}^{commit}`,
      ],
      { readOnly: true },
    );
    if (!refCheck.ok || !refCheck.stdout.trim()) {
      return {
        ok: false,
        reason: "missing_branch",
        guidance: `Base branch or ref "${trimmed}" does not exist in this repository. Create or fetch it locally, or omit baseRef to branch from HEAD (${baseCommit.slice(0, 8)}).`,
      };
    }
    baseCommit = refCheck.stdout.trim();
  }

  const branchRes = runGit(
    canonicalRoot,
    [...overrides, "rev-parse", "--abbrev-ref", "HEAD"],
    { readOnly: true },
  );
  const rawBranch = branchRes.ok ? branchRes.stdout.trim() : "";
  const currentBranch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;

  const statusRes = runGit(
    canonicalRoot,
    [
      ...overrides,
      "status",
      "--porcelain=v1",
      "--no-renames",
      "--ignore-submodules=all",
    ],
    { readOnly: true },
  );
  const dirtyFiles = statusRes.ok ? parsePorcelainFiles(statusRes.stdout) : [];

  return {
    ok: true,
    canonicalRoot,
    baseCommit,
    currentBranch,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
  };
}

/**
 * Creates an isolated Git worktree with a new unique branch at `baseCommit`.
 * Does not touch the source checkout's working tree or index.
 */
export function createGitWorktree(
  repoPath: string,
  worktreePath: string,
  branch: string,
  baseCommit: string,
): { ok: true; canonicalPath: string } | { ok: false; error: string } {
  const overrides = findRepoHelperOverrides(repoPath);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const res = runGit(repoPath, [
    ...overrides,
    "worktree",
    "add",
    "-b",
    branch,
    "--",
    worktreePath,
    baseCommit,
  ]);
  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr.trim() || "Failed to allocate Git worktree",
    };
  }
  const canonicalPath = safeRealpath(worktreePath) ?? path.resolve(worktreePath);
  return { ok: true, canonicalPath };
}

export interface WorktreeState {
  readonly exists: boolean;
  readonly dirty: boolean;
  readonly dirtyFiles: readonly string[];
  readonly commitsAhead: number;
}

export function inspectWorktreeState(
  worktreePath: string,
  baseCommit: string,
): WorktreeState {
  if (!fs.existsSync(worktreePath)) {
    return { exists: false, dirty: false, dirtyFiles: [], commitsAhead: 0 };
  }
  const overrides = findRepoHelperOverrides(worktreePath);
  const statusRes = runGit(
    worktreePath,
    [
      ...overrides,
      "status",
      "--porcelain=v1",
      "--no-renames",
      "--ignore-submodules=all",
    ],
    { readOnly: true },
  );
  const dirtyFiles = statusRes.ok ? parsePorcelainFiles(statusRes.stdout) : [];

  const aheadRes = runGit(
    worktreePath,
    [...overrides, "rev-list", "--count", `${baseCommit}..HEAD`],
    { readOnly: true },
  );
  const commitsAhead = aheadRes.ok
    ? Math.max(0, Number.parseInt(aheadRes.stdout.trim(), 10) || 0)
    : 0;

  return {
    exists: true,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
    commitsAhead,
  };
}

export interface DiffFileEntry {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted" | "untracked";
}

export interface WorktreeDiffResult {
  readonly diff: string;
  readonly files: readonly DiffFileEntry[];
  readonly commitsAhead: number;
  readonly contentHash: string;
  readonly truncated: boolean;
}

/**
 * Produces a bounded, reviewable unified diff from `baseCommit` to the current
 * worktree state (committed + staged + unstaged), plus an untracked file list.
 */
export function computeWorktreeDiff(
  worktreePath: string,
  baseCommit: string,
  maxBytes = DEFAULT_MAX_DIFF_BYTES,
): WorktreeDiffResult {
  const overrides = findRepoHelperOverrides(worktreePath);
  const nameStatusRes = runGit(
    worktreePath,
    [
      ...overrides,
      "diff",
      "--name-status",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      baseCommit,
    ],
    { readOnly: true },
  );

  const files: DiffFileEntry[] = [];
  if (nameStatusRes.ok) {
    for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [code, ...rest] = line.split("\t");
      const filePath = rest.join("\t").trim();
      if (!filePath) continue;
      const status =
        code?.startsWith("A")
          ? "added"
          : code?.startsWith("D")
            ? "deleted"
            : "modified";
      files.push({ path: filePath, status });
    }
  }

  const untrackedRes = runGit(
    worktreePath,
    [...overrides, "ls-files", "--others", "--exclude-standard"],
    { readOnly: true },
  );
  if (untrackedRes.ok) {
    for (const line of untrackedRes.stdout.split(/\r?\n/)) {
      const filePath = line.trim();
      if (filePath) files.push({ path: filePath, status: "untracked" });
    }
  }

  const diffRes = runGit(
    worktreePath,
    [
      ...overrides,
      "diff",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      baseCommit,
    ],
    { readOnly: true, maxBuffer: Math.max(maxBytes * 2, 1024 * 1024) },
  );

  const rawDiff = diffRes.ok ? diffRes.stdout : "";
  const rawBuffer = Buffer.from(rawDiff, "utf8");
  const truncated = rawBuffer.byteLength > maxBytes;
  const diff = truncated
    ? rawBuffer.subarray(0, maxBytes).toString("utf8")
    : rawDiff;

  const aheadRes = runGit(
    worktreePath,
    [...overrides, "rev-list", "--count", `${baseCommit}..HEAD`],
    { readOnly: true },
  );
  const commitsAhead = aheadRes.ok
    ? Math.max(0, Number.parseInt(aheadRes.stdout.trim(), 10) || 0)
    : 0;

  const untrackedManifest = files
    .filter((f) => f.status === "untracked")
    .map((f) => `?? ${f.path}`)
    .join("\n");

  const contentHash = createHash("sha256")
    .update(baseCommit)
    .update("\0")
    .update(rawDiff)
    .update("\0")
    .update(untrackedManifest)
    .digest("hex");

  return {
    diff,
    files,
    commitsAhead,
    contentHash,
    truncated,
  };
}

/**
 * Removes a clean Git worktree (never uses --force) and deletes its temporary
 * branch only if fully merged (`branch -d`).
 */
export function removeCleanGitWorktree(
  repoPath: string,
  worktreePath: string,
  branch: string,
): { ok: true } | { ok: false; error: string } {
  const overrides = findRepoHelperOverrides(repoPath);
  const removeRes = runGit(repoPath, [
    ...overrides,
    "worktree",
    "remove",
    "--",
    worktreePath,
  ]);
  if (!removeRes.ok) {
    return {
      ok: false,
      error: removeRes.stderr.trim() || "Failed to remove clean worktree",
    };
  }
  // Delete the temporary branch safely (lowercase -d refuses if unmerged).
  runGit(repoPath, [...overrides, "branch", "-d", "--", branch]);
  return { ok: true };
}

export function pruneMissingWorktrees(repoPath: string): void {
  if (!fs.existsSync(repoPath)) return;
  const overrides = findRepoHelperOverrides(repoPath);
  runGit(repoPath, [...overrides, "worktree", "prune"]);
}
