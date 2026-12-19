import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { isAbsolute } from "node:path";
import path from "node:path";
import { z } from "zod";
import type { Output, routes } from "@relay/contracts";
import type { Handlers } from "../http/index.ts";
import { fail } from "../store/errors.ts";
import { readGitMetadata } from "./git.ts";
import {
  scanRootsAsync,
  type DiscoveredCandidate,
  type ScanOptions,
} from "./scanner.ts";

type ScanOutput = Output<"POST /scans">;
type ProjectSource = z.output<
  (typeof routes)["POST /projects"]["input"]
>["source"];

interface StoredScan {
  readonly id: string;
  readonly requestId: string;
  readonly controller: AbortController;
  status: ScanOutput["status"];
  candidates: DiscoveredCandidate[];
}

function hashPayload(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Validates and canonicalizes a local folder path for project relinking.
 * Rejects non-root subdirectories when `expectedKind === "git"`.
 * Never executes repository code or mutates the target directory.
 */
export function validateRelinkSource(
  rawPath: string,
  expectedKind: "git" | "folder" | "auto",
): ProjectSource {
  const trimmed = rawPath.trim();
  if (!isAbsolute(trimmed)) {
    fail("invalid_input", "Enter an absolute folder path");
  }

  let canonicalFolder: string;
  try {
    canonicalFolder = fs.realpathSync(trimmed);
    if (!fs.statSync(canonicalFolder).isDirectory()) {
      fail("invalid_input", "Relink target is not a directory");
    }
  } catch (err) {
    if (err instanceof Error && err.name === "StoreError") throw err;
    fail(
      "invalid_input",
      "Relink target directory does not exist or is inaccessible",
    );
  }

  if (expectedKind === "git") {
    if (!fs.existsSync(path.join(canonicalFolder, ".git"))) {
      fail("invalid_input", "Relink target is not a Git repository root");
    }
    const git = readGitMetadata(canonicalFolder);
    if (!git || git.canonicalRoot !== canonicalFolder) {
      fail("invalid_input", "Relink target is not a valid Git repository root");
    }
    return {
      kind: "git",
      canonicalFolder: git.canonicalRoot,
      repoIdentity: git.repoIdentity,
      available: true,
    };
  }

  if (
    expectedKind === "auto" &&
    fs.existsSync(path.join(canonicalFolder, ".git"))
  ) {
    const git = readGitMetadata(canonicalFolder);
    if (git && git.canonicalRoot === canonicalFolder) {
      return {
        kind: "git",
        canonicalFolder: git.canonicalRoot,
        repoIdentity: git.repoIdentity,
        available: true,
      };
    }
  }

  return {
    kind: "folder",
    canonicalFolder,
    repoIdentity: null,
    available: true,
  };
}

function toContractScan(scan: StoredScan): ScanOutput {
  return {
    id: scan.id,
    status: scan.status,
    candidates: scan.candidates.map((c) => ({
      id: c.id,
      name: c.name,
      source: c.source,
    })),
  };
}

/**
 * Exports async, cancellable discovery route handlers (`POST /scans`,
 * `GET /scans/{id}`, `POST /imports`) compatible with `createLocalServer`.
 */
export function createDiscoveryHandlers(
  options: Omit<ScanOptions, "signal"> & {
    maxRetainedScans?: number;
    maxActiveScans?: number;
  } = {},
): Handlers & {
  cancelScan(scanId: string): boolean;
  getScanDetails(scanId: string): DiscoveredCandidate[] | null;
} {
  const maxRetainedScans = options.maxRetainedScans ?? 50;
  const maxActiveScans = options.maxActiveScans ?? 10;
  const scans = new Map<string, StoredScan>();
  const scansByRequestId = new Map<
    string,
    { inputHash: string; scanId: string }
  >();
  const importsByRequestId = new Map<
    string,
    { inputHash: string; projectIds: string[] }
  >();

  function activeScanCount(): number {
    let count = 0;
    for (const scan of scans.values()) {
      if (scan.status === "scanning") count++;
    }
    return count;
  }

  function pruneScans() {
    if (scans.size > maxRetainedScans) {
      for (const [id, scan] of scans) {
        if (scans.size <= maxRetainedScans) break;
        if (scan.status !== "scanning") {
          scans.delete(id);
          scansByRequestId.delete(scan.requestId);
        }
      }
    }
    if (importsByRequestId.size > maxRetainedScans) {
      for (const key of importsByRequestId.keys()) {
        if (importsByRequestId.size <= maxRetainedScans) break;
        importsByRequestId.delete(key);
      }
    }
  }

  return {
    cancelScan(scanId: string): boolean {
      const scan = scans.get(scanId);
      if (!scan || scan.status !== "scanning") return false;
      scan.controller.abort();
      scan.status = "cancelled";
      return true;
    },

    getScanDetails(scanId: string): DiscoveredCandidate[] | null {
      return scans.get(scanId)?.candidates ?? null;
    },

    "POST /scans": (input) => {
      if (
        input.roots.length > 32 ||
        input.roots.some((root) => !isAbsolute(root))
      ) {
        fail("invalid_input", "Select up to 32 absolute folder paths");
      }
      const inputHash = hashPayload({ roots: input.roots });
      const prior = scansByRequestId.get(input.requestId);
      if (prior) {
        if (prior.inputHash !== inputHash) {
          fail("invalid_input", "Request ID reused for a different scan");
        }
        const existingScan = scans.get(prior.scanId);
        if (existingScan) return toContractScan(existingScan);
      }

      if (activeScanCount() >= maxActiveScans) {
        fail("stale_state", "Too many active scans; wait or cancel one first");
      }

      const id = `scan-${randomUUID()}`;
      const controller = new AbortController();
      const record: StoredScan = {
        id,
        requestId: input.requestId,
        controller,
        status: "scanning",
        candidates: [],
      };
      scans.set(id, record);
      scansByRequestId.set(input.requestId, { inputHash, scanId: id });
      pruneScans();

      void scanRootsAsync(input.roots, {
        ...options,
        signal: controller.signal,
      })
        .then((report) => {
          if (record.status === "scanning") {
            record.candidates = report.candidates;
            record.status = report.status;
          }
        })
        .catch(() => {
          if (record.status === "scanning") {
            record.status = "failed";
          }
        });

      return toContractScan(record);
    },

    "GET /scans/{id}": ({ id }) => {
      const scan = scans.get(id);
      if (!scan) fail("not_found", `Unknown scan ${id}`);
      return toContractScan(scan);
    },

    "POST /imports": (input, { actor, store }) => {
      const inputHash = hashPayload({
        scanId: input.scanId,
        candidateIds: input.candidateIds,
      });
      const priorImport = importsByRequestId.get(input.requestId);
      if (priorImport) {
        if (priorImport.inputHash !== inputHash) {
          fail("invalid_input", "Request ID reused for a different import");
        }
        const current = store.snapshot().projects;
        return priorImport.projectIds
          .map((pid) => current.find((p) => p.id === pid))
          .filter((p): p is NonNullable<typeof p> => Boolean(p));
      }

      const scan = scans.get(input.scanId);
      if (!scan) fail("not_found", `Unknown scan ${input.scanId}`);
      if (scan.status !== "complete") {
        fail("stale_state", `Cannot import from scan in state ${scan.status}`);
      }

      const selected: DiscoveredCandidate[] = [];
      for (const candidateId of input.candidateIds) {
        const match = scan.candidates.find((c) => c.id === candidateId);
        if (!match) {
          fail("invalid_input", `Unknown candidate ${candidateId}`);
        }
        if (!selected.some((s) => s.id === match.id)) {
          selected.push(match);
        }
      }

      // Revalidate all selected paths before writing; require fresh preview if replaced/changed
      const revalidatedSources = selected.map((candidate) => {
        try {
          if (fs.lstatSync(candidate.source.canonicalFolder).isSymbolicLink()) {
            fail(
              "stale_state",
              "Candidate path changed to a symlink since preview; run a fresh scan",
            );
          }
        } catch (err) {
          if (err instanceof Error && err.name === "StoreError") throw err;
          fail("invalid_input", "Candidate folder is no longer accessible");
        }

        const fresh = validateRelinkSource(
          candidate.source.canonicalFolder,
          candidate.source.kind,
        );
        if (
          fresh.canonicalFolder !== candidate.source.canonicalFolder ||
          fresh.repoIdentity !== candidate.source.repoIdentity
        ) {
          fail(
            "stale_state",
            "Candidate identity changed since preview; run a fresh scan",
          );
        }
        return fresh;
      });

      const existing = store.snapshot().projects;
      const results = selected.map((candidate, idx) => {
        const source = revalidatedSources[idx]!;
        const duplicate = existing.find(
          (p) =>
            p.source.canonicalFolder !== null &&
            p.source.canonicalFolder === source.canonicalFolder,
        );
        if (duplicate) {
          return duplicate;
        }
        const created = store.request(actor, "POST /projects", {
          requestId: `${input.requestId}:${candidate.id}`,
          name: candidate.name,
          source,
        });
        existing.push(created);
        return created;
      });

      importsByRequestId.set(input.requestId, {
        inputHash,
        projectIds: results.map((r) => r.id),
      });
      pruneScans();
      return results;
    },
  };
}
