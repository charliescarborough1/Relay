import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type GitRepoKind = "repo" | "worktree" | "submodule";

export interface GitMetadata {
  readonly kind: GitRepoKind;
  readonly canonicalRoot: string;
  readonly commonDir: string;
  readonly gitDir: string;
  readonly repoIdentity: string;
  readonly branch: string | null;
  readonly dirty: boolean;
  readonly latestCommit: {
    readonly hash: string;
    readonly subject: string;
    readonly committedAt: string;
  } | null;
}

function buildSafeGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: "C" };
  env.GIT_CONFIG_COUNT = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_ALLOW_PROTOCOL = "";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return env;
}

const READ_ONLY_GIT_FLAGS = [
  "--no-optional-locks",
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
] as const;

function runGitReadOnly(
  cwd: string,
  args: string[],
  timeoutMs: number,
): string | null {
  try {
    return execFileSync("git", [...READ_ONLY_GIT_FLAGS, ...args], {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      env: buildSafeGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function classifyGitKind(
  dirPath: string,
  gitDir: string,
  commonDir: string,
): GitRepoKind {
  const dotGitPath = path.join(dirPath, ".git");
  try {
    const stat = fs.lstatSync(dotGitPath);
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGitPath, "utf8");
      if (
        content.includes("/modules/") ||
        gitDir.includes(`${path.sep}modules${path.sep}`)
      ) {
        return "submodule";
      }
      if (gitDir !== commonDir) {
        return "worktree";
      }
    }
  } catch {
    // Fall through to path-based classification
  }
  if (gitDir !== commonDir) {
    return "worktree";
  }
  return "repo";
}

function findRepoHelperOverrides(
  cwd: string,
  timeoutMs: number,
): string[] | null {
  const configured = runGitReadOnly(
    cwd,
    ["config", "--includes", "--null", "--name-only", "--list"],
    timeoutMs,
  );
  if (configured === null) return null;
  const helper =
    /^(filter\..*\.(clean|smudge|process|required)|diff\..*\.(textconv|command)|diff\.external)$/i;
  const overrides: string[] = [];
  for (const key of new Set(
    configured.split("\0").filter((key) => helper.test(key)),
  )) {
    overrides.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
  }

  return overrides;
}

/**
 * Reads local Git metadata (common dir, worktree/submodule kind, branch,
 * dirty indicator, and latest commit) using bounded, strictly read-only Git
 * commands. Requires `dirPath` itself to be a Git repository/worktree root
 * (rejects subdirectories) and fails closed on uncertainty.
 */
export function readGitMetadata(
  dirPath: string,
  options: { timeoutMs?: number } = {},
): GitMetadata | null {
  const timeoutMs = options.timeoutMs ?? 2000;
  const canonicalRoot = safeRealpath(dirPath);
  if (!canonicalRoot) return null;

  try {
    if (!fs.existsSync(path.join(canonicalRoot, ".git"))) {
      return null;
    }
  } catch {
    return null;
  }

  const helperOverrides = findRepoHelperOverrides(canonicalRoot, timeoutMs);
  if (helperOverrides === null) return null;

  const rawTopLevel = runGitReadOnly(
    canonicalRoot,
    [...helperOverrides, "rev-parse", "--show-toplevel"],
    timeoutMs,
  );
  if (!rawTopLevel) return null;
  const topLevel = safeRealpath(rawTopLevel);
  if (topLevel !== canonicalRoot) return null;

  const rawGitDir = runGitReadOnly(
    canonicalRoot,
    [...helperOverrides, "rev-parse", "--git-dir"],
    timeoutMs,
  );
  const rawCommonDir = runGitReadOnly(
    canonicalRoot,
    [...helperOverrides, "rev-parse", "--git-common-dir"],
    timeoutMs,
  );
  if (!rawGitDir || !rawCommonDir) return null;

  const gitDir = safeRealpath(path.resolve(canonicalRoot, rawGitDir));
  const commonDir = safeRealpath(path.resolve(canonicalRoot, rawCommonDir));
  if (!gitDir || !commonDir) return null;

  const kind = classifyGitKind(canonicalRoot, gitDir, commonDir);

  const branch = runGitReadOnly(
    canonicalRoot,
    [...helperOverrides, "rev-parse", "--abbrev-ref", "HEAD"],
    timeoutMs,
  );
  if (branch === null) return null;

  const porcelain = runGitReadOnly(
    canonicalRoot,
    [
      ...helperOverrides,
      "-c",
      "diff.external=",
      "status",
      "--porcelain=v1",
      "--no-renames",
      "--ignore-submodules=all",
    ],
    timeoutMs,
  );
  if (porcelain === null) return null;
  const dirty = porcelain.length > 0;

  const logOut = runGitReadOnly(
    canonicalRoot,
    [...helperOverrides, "log", "-1", "--format=%H%n%s%n%cI"],
    timeoutMs,
  );
  let latestCommit: GitMetadata["latestCommit"] = null;
  if (logOut) {
    const [hash, subject, committedAt] = logOut.split("\n");
    if (hash && committedAt) {
      latestCommit = {
        hash,
        subject: subject ?? "",
        committedAt,
      };
    }
  }

  return {
    kind,
    canonicalRoot,
    commonDir,
    gitDir,
    repoIdentity: `git:${commonDir}`,
    branch,
    dirty,
    latestCommit,
  };
}
