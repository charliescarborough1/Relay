import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DisposableFixture {
  readonly tempRoot: string;
  cleanup(): void;
}

const INHERITED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
] as const;

function buildIsolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of INHERITED_GIT_ENV_KEYS) {
    delete env[key];
  }
  env.GIT_AUTHOR_NAME = "Relay Fixture";
  env.GIT_AUTHOR_EMAIL = "fixture@relay.local";
  env.GIT_COMMITTER_NAME = "Relay Fixture";
  env.GIT_COMMITTER_EMAIL = "fixture@relay.local";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return env;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: buildIsolatedGitEnv(),
  }).trim();
}

function initGitRepo(dir: string, initialFile = "README.md", content = "# Fixture\n"): string {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, initialFile), content, "utf8");
  runGit(dir, ["add", initialFile]);
  runGit(dir, ["commit", "-m", "Initial fixture commit"]);
  return runGit(dir, ["rev-parse", "HEAD"]);
}

function makeTempRoot(prefix = "relay-fixture-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function safeCleanup(tempRoot: string): void {
  const tmpBase = fs.realpathSync(os.tmpdir());
  if (!tempRoot.startsWith(tmpBase + path.sep)) {
    throw new Error(`Refusing to clean up non-temp directory: ${tempRoot}`);
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

export interface DirtyGitRepoFixture extends DisposableFixture {
  readonly repoPath: string;
  readonly baseCommit: string;
  readonly modifiedFile: string;
  readonly untrackedFile: string;
}

export function createDirtyGitRepo(): DirtyGitRepoFixture {
  const tempRoot = makeTempRoot("relay-dirty-");
  const repoPath = path.join(tempRoot, "dirty-repo");
  const baseCommit = initGitRepo(repoPath, "app.txt", "clean\n");
  const modifiedFile = path.join(repoPath, "app.txt");
  const untrackedFile = path.join(repoPath, "scratch.tmp");
  fs.writeFileSync(modifiedFile, "dirty-uncommitted\n", "utf8");
  fs.writeFileSync(untrackedFile, "untracked\n", "utf8");
  return {
    tempRoot,
    repoPath,
    baseCommit,
    modifiedFile,
    untrackedFile,
    cleanup: () => safeCleanup(tempRoot),
  };
}

export interface DuplicatePathFixture extends DisposableFixture {
  readonly canonicalPath: string;
  readonly aliasPath: string;
}

export function createDuplicatePath(): DuplicatePathFixture {
  const tempRoot = makeTempRoot("relay-dup-");
  const canonicalPath = path.join(tempRoot, "real-repo");
  initGitRepo(canonicalPath);
  const aliasPath = path.join(tempRoot, "alias-repo");
  fs.symlinkSync(canonicalPath, aliasPath, "dir");
  return {
    tempRoot,
    canonicalPath: fs.realpathSync(canonicalPath),
    aliasPath,
    cleanup: () => safeCleanup(tempRoot),
  };
}

export interface MovedFolderFixture extends DisposableFixture {
  readonly originalPath: string;
  readonly movedPath: string;
  readonly commit: string;
}

export function createMovedFolder(): MovedFolderFixture {
  const tempRoot = makeTempRoot("relay-moved-");
  const originalPath = path.join(tempRoot, "before-move");
  const commit = initGitRepo(originalPath);
  const movedPath = path.join(tempRoot, "after-move");
  fs.renameSync(originalPath, movedPath);
  return {
    tempRoot,
    originalPath,
    movedPath,
    commit,
    cleanup: () => safeCleanup(tempRoot),
  };
}

export interface NonGitFolderFixture extends DisposableFixture {
  readonly folderPath: string;
  readonly sampleFile: string;
}

export function createNonGitFolder(): NonGitFolderFixture {
  const tempRoot = makeTempRoot("relay-nongit-");
  const folderPath = path.join(tempRoot, "plain-folder");
  fs.mkdirSync(folderPath, { recursive: true });
  const sampleFile = path.join(folderPath, "notes.md");
  fs.writeFileSync(sampleFile, "# Plain non-Git project\n", "utf8");
  return {
    tempRoot,
    folderPath,
    sampleFile,
    cleanup: () => safeCleanup(tempRoot),
  };
}

export interface NestedRepoFixture extends DisposableFixture {
  readonly outerRepoPath: string;
  readonly innerRepoPath: string;
  readonly outerCommit: string;
  readonly innerCommit: string;
}

export function createNestedRepo(): NestedRepoFixture {
  const tempRoot = makeTempRoot("relay-nested-");
  const outerRepoPath = path.join(tempRoot, "outer-repo");
  const outerCommit = initGitRepo(outerRepoPath, "outer.txt", "outer\n");
  const innerRepoPath = path.join(outerRepoPath, "packages", "inner-repo");
  const innerCommit = initGitRepo(innerRepoPath, "inner.txt", "inner\n");
  return {
    tempRoot,
    outerRepoPath,
    innerRepoPath,
    outerCommit,
    innerCommit,
    cleanup: () => safeCleanup(tempRoot),
  };
}
