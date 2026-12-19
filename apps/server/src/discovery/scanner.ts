import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readGitMetadata, type GitMetadata, type GitRepoKind } from "./git.ts";

export const DEFAULT_IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  "vendor",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".direnv",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".agentsroom",
  ".Trash",
  "relay-worktrees",
  ".worktrees",
]);

export interface DiscoveredCandidate {
  readonly id: string;
  readonly name: string;
  readonly source: {
    readonly kind: "git" | "folder";
    readonly canonicalFolder: string;
    readonly repoIdentity: string | null;
    readonly available: true;
  };
  readonly gitKind: GitRepoKind | null;
  readonly nestedUnder: string | null;
  readonly git: GitMetadata | null;
}

export interface ScanOptions {
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxQueue?: number;
  readonly maxCandidates?: number;
  readonly yieldEvery?: number;
  readonly gitTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly ignoredDirs?: ReadonlySet<string>;
}

export interface ScanReport {
  readonly status: "complete" | "cancelled";
  readonly candidates: DiscoveredCandidate[];
  readonly skippedCount: number;
}

function candidateId(canonicalPath: string): string {
  return (
    "cand-" +
    createHash("sha256").update(canonicalPath).digest("hex").slice(0, 12)
  );
}

function isWithinRoot(targetPath: string, canonicalRoot: string): boolean {
  return (
    targetPath === canonicalRoot ||
    targetPath.startsWith(canonicalRoot + path.sep)
  );
}

function deduplicateRoots(roots: readonly string[]): {
  uniqueRoots: string[];
  skippedCount: number;
} {
  const seen = new Set<string>();
  const uniqueRoots: string[] = [];
  let skippedCount = 0;

  for (const rawRoot of roots) {
    try {
      const canonical = fs.realpathSync(rawRoot);
      if (!fs.statSync(canonical).isDirectory()) {
        skippedCount++;
        continue;
      }
      if (!seen.has(canonical)) {
        seen.add(canonical);
        uniqueRoots.push(canonical);
      }
    } catch {
      skippedCount++;
    }
  }

  return { uniqueRoots, skippedCount };
}

/**
 * Bounded, cancellable, async project discovery over explicitly selected roots.
 * Deduplicates roots before traversal, yields during traversal so cancellation
 * can abort in-flight scans, and never falls back to manual for unreadable roots.
 */
export async function scanRootsAsync(
  roots: readonly string[],
  options: ScanOptions = {},
): Promise<ScanReport> {
  const maxDepth = options.maxDepth ?? 6;
  const maxEntries = options.maxEntries ?? 5000;
  const maxQueue = options.maxQueue ?? 5000;
  const maxCandidates = options.maxCandidates ?? 500;
  const yieldEvery = options.yieldEvery ?? 16;
  const ignoredDirs = options.ignoredDirs ?? DEFAULT_IGNORED_DIRS;
  const signal = options.signal;

  const { uniqueRoots, skippedCount: initialSkipped } = deduplicateRoots(roots);
  const seenCanonical = new Set<string>();
  const candidates: DiscoveredCandidate[] = [];
  let visited = 0;
  let skippedCount = initialSkipped;

  for (const canonicalRoot of uniqueRoots) {
    if (signal?.aborted) {
      return { status: "cancelled", candidates, skippedCount };
    }
    if (visited >= maxEntries || candidates.length >= maxCandidates) {
      break;
    }

    let rootReadable = false;
    let rootHadGitMarker = false;
    const queue: Array<{
      dir: string;
      depth: number;
      parentRepo: string | null;
    }> = [{ dir: canonicalRoot, depth: 0, parentRepo: null }];

    while (queue.length > 0) {
      if (signal?.aborted) {
        return { status: "cancelled", candidates, skippedCount };
      }
      if (visited >= maxEntries || candidates.length >= maxCandidates) {
        break;
      }

      const current = queue.shift()!;
      visited++;

      if (visited % yieldEvery === 0) {
        await new Promise((r) => setImmediate(r));
        if (signal?.aborted) {
          return { status: "cancelled", candidates, skippedCount };
        }
      }

      if (seenCanonical.has(current.dir)) {
        continue;
      }
      seenCanonical.add(current.dir);

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current.dir, { withFileTypes: true });
        if (current.dir === canonicalRoot) {
          rootReadable = true;
        }
      } catch {
        skippedCount++;
        continue;
      }

      const hasDotGit = entries.some((e) => e.name === ".git");
      if (hasDotGit && current.dir === canonicalRoot) {
        rootHadGitMarker = true;
      }
      let nextParentRepo = current.parentRepo;

      if (hasDotGit) {
        const git = readGitMetadata(current.dir, {
          ...(options.gitTimeoutMs !== undefined
            ? { timeoutMs: options.gitTimeoutMs }
            : {}),
        });
        if (git) {
          candidates.push({
            id: candidateId(git.canonicalRoot),
            name: path.basename(git.canonicalRoot) || "Repository",
            source: {
              kind: "git",
              canonicalFolder: git.canonicalRoot,
              repoIdentity: git.repoIdentity,
              available: true,
            },
            gitKind: git.kind,
            nestedUnder: current.parentRepo,
            git,
          });
          nextParentRepo = git.canonicalRoot;
          if (candidates.length >= maxCandidates) {
            break;
          }
        }
      }

      if (current.depth >= maxDepth) {
        continue;
      }

      for (const entry of entries) {
        if (ignoredDirs.has(entry.name)) {
          continue;
        }
        if (queue.length >= maxQueue) {
          break;
        }
        const childPath = path.join(current.dir, entry.name);
        if (entry.isSymbolicLink()) {
          let realChild: string;
          try {
            realChild = fs.realpathSync(childPath);
          } catch {
            skippedCount++;
            continue;
          }
          if (!isWithinRoot(realChild, canonicalRoot)) {
            skippedCount++;
            continue;
          }
          try {
            if (!fs.statSync(realChild).isDirectory()) continue;
          } catch {
            skippedCount++;
            continue;
          }
          if (!seenCanonical.has(realChild)) {
            queue.push({
              dir: realChild,
              depth: current.depth + 1,
              parentRepo: nextParentRepo,
            });
          }
          continue;
        }

        if (entry.isDirectory()) {
          let realChild: string;
          try {
            realChild = fs.realpathSync(childPath);
          } catch {
            skippedCount++;
            continue;
          }
          if (!seenCanonical.has(realChild)) {
            queue.push({
              dir: realChild,
              depth: current.depth + 1,
              parentRepo: nextParentRepo,
            });
          }
        }
      }
    }

    // Only fall back to manual non-Git folder if the root was readable,
    // had no .git marker (failed Git inspection never downgrades to plain folder),
    // was not cancelled, and no candidate already lives inside canonicalRoot.
    const hasCandidateInsideRoot = candidates.some((c) =>
      isWithinRoot(c.source.canonicalFolder, canonicalRoot),
    );
    if (
      rootReadable &&
      !rootHadGitMarker &&
      !signal?.aborted &&
      !hasCandidateInsideRoot &&
      candidates.length < maxCandidates
    ) {
      candidates.push({
        id: candidateId(canonicalRoot),
        name: path.basename(canonicalRoot) || "Folder",
        source: {
          kind: "folder",
          canonicalFolder: canonicalRoot,
          repoIdentity: null,
          available: true,
        },
        gitKind: null,
        nestedUnder: null,
        git: null,
      });
    }
  }

  return {
    status: signal?.aborted ? "cancelled" : "complete",
    candidates,
    skippedCount,
  };
}
