import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as contracts from "@relay/contracts";
import { readGitMetadata } from "../discovery/git.ts";
import { fail } from "../store/errors.ts";
import type { Store } from "../store/index.ts";
import {
  computeWorktreeDiff,
  createGitWorktree,
  inspectGitRepo,
  inspectWorktreeState,
  pruneMissingWorktrees,
  removeCleanGitWorktree,
  safeRealpath,
  type DiffFileEntry,
} from "./git.ts";

export type WorkspaceRecord = z.infer<typeof contracts.workspace>;
type ProjectRecord = z.infer<typeof contracts.project>;

export const NON_GIT_SENTINEL = "non-git";
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;

export interface WorkspaceIsolation {
  readonly kind: "git-worktree" | "non-git-shared";
  readonly conflictPrevention: "separate-worktree" | "exclusive-write-lease";
  readonly sandboxed: false;
  readonly processPrivileges: "local-user";
  readonly note: string;
}

export const GIT_WORKTREE_ISOLATION: WorkspaceIsolation = Object.freeze({
  kind: "git-worktree",
  conflictPrevention: "separate-worktree",
  sandboxed: false,
  processPrivileges: "local-user",
  note: "Git worktrees separate file edits across parallel writers, but share repository metadata and run with ordinary local user privileges. This is file-conflict prevention, not OS process sandboxing.",
});

export const NON_GIT_ISOLATION: WorkspaceIsolation = Object.freeze({
  kind: "non-git-shared",
  conflictPrevention: "exclusive-write-lease",
  sandboxed: false,
  processPrivileges: "local-user",
  note: "Non-Git folders share one working directory guarded by an exclusive write lease. Only one active writer is allowed at a time, and processes run with ordinary local user privileges without OS sandboxing.",
});

export function isolationForWorkspace(
  workspace: Pick<WorkspaceRecord, "baseCommit" | "branch">,
): WorkspaceIsolation {
  return workspace.baseCommit === NON_GIT_SENTINEL
    ? NON_GIT_ISOLATION
    : GIT_WORKTREE_ISOLATION;
}

export interface AllocateWorkspaceInput {
  readonly requestId: string;
  readonly projectId: string;
  readonly holder: string;
  readonly mode?: "write" | "read";
  readonly baseRef?: string;
  readonly leaseTtlMs?: number;
}

export interface AllocateWorkspaceResult {
  readonly workspace: WorkspaceRecord;
  readonly isolation: WorkspaceIsolation;
  readonly sourceDirty: boolean;
  readonly sourceDirtyFiles: readonly string[];
  readonly guidance?: string;
}

export interface RenewLeaseInput {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly holder: string;
  readonly leaseTtlMs?: number;
}

export interface ReleaseLeaseInput {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly holder: string;
}

export interface CleanupWorkspaceInput {
  readonly requestId: string;
  readonly workspaceId: string;
}

export interface CleanupWorkspaceResult {
  readonly workspaceId: string;
  readonly cleaned: boolean;
  readonly retained: boolean;
  readonly reason:
    | "clean_worktree_removed"
    | "already_missing_on_disk"
    | "non_git_record_removed"
    | "dirty_worktree"
    | "unmerged_commits"
    | "removal_failed";
  readonly dirtyFiles: readonly string[];
  readonly commitsAhead: number;
  readonly guidance?: string;
}

export interface WorkspaceDiff {
  readonly workspaceId: string;
  readonly kind: "git-worktree" | "non-git";
  readonly available: boolean;
  readonly baseCommit: string;
  readonly branch: string;
  readonly diff: string;
  readonly files: readonly DiffFileEntry[];
  readonly commitsAhead: number;
  readonly contentHash: string;
  readonly truncated: boolean;
  readonly guidance?: string;
}

export interface VerifiedWorkspace {
  readonly workspace: WorkspaceRecord;
  readonly cwd: string;
  readonly isolation: WorkspaceIsolation;
}

export interface ReconciledWorkspace {
  readonly workspace: WorkspaceRecord;
  readonly isolation: WorkspaceIsolation;
  readonly existsOnDisk: boolean;
  readonly leaseActive: boolean;
  readonly abandoned: boolean;
  readonly dirty: boolean;
  readonly dirtyFiles: readonly string[];
  readonly commitsAhead: number;
  readonly retainedDirty: boolean;
}

export interface WorkspaceManagerOptions {
  readonly store: Store;
  readonly worktreesRoot: string;
  readonly now?: () => number;
  readonly leaseTtlMs?: number;
}

const allocateSchema = z.strictObject({
  requestId: contracts.id,
  projectId: contracts.id,
  holder: contracts.id,
  mode: z.enum(["write", "read"]).default("write"),
  baseRef: z.string().trim().min(1).optional(),
  leaseTtlMs: z.int().positive().max(24 * 60 * 60 * 1000).optional(),
});

const renewSchema = z.strictObject({
  requestId: contracts.id,
  workspaceId: contracts.id,
  holder: contracts.id,
  leaseTtlMs: z.int().positive().max(24 * 60 * 60 * 1000).optional(),
});

const releaseSchema = z.strictObject({
  requestId: contracts.id,
  workspaceId: contracts.id,
  holder: contracts.id,
});

const cleanupSchema = z.strictObject({
  requestId: contracts.id,
  workspaceId: contracts.id,
});

function parseInput<S extends z.ZodType>(
  schema: S,
  raw: unknown,
): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) fail("invalid_input", z.prettifyError(result.error));
  return result.data;
}

function isLeaseActive(
  lease: WorkspaceRecord["writerLease"],
  nowMs: number,
): boolean {
  if (!lease) return false;
  return Date.parse(lease.expiresAt) > nowMs;
}

function makeShortId(): string {
  return randomBytes(6).toString("hex");
}

/**
 * Manages isolated Git worktrees, non-Git exclusive write leases, reviewable
 * diffs, restart reconciliation, and explicit non-destructive cleanup.
 */
export function createWorkspaceManager(options: WorkspaceManagerOptions) {
  const { store } = options;
  const worktreesRoot = path.resolve(options.worktreesRoot);
  const now = options.now ?? Date.now;
  const defaultLeaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;

  function list(projectId?: string): WorkspaceRecord[] {
    const all = store.snapshot().workspaces;
    return projectId ? all.filter((w) => w.projectId === projectId) : all;
  }

  function get(workspaceId: string): WorkspaceRecord | undefined {
    return store.snapshot().workspaces.find((w) => w.id === workspaceId);
  }

  function getProject(projectId: string): ProjectRecord {
    const project = store.snapshot().projects.find((p) => p.id === projectId);
    if (!project) fail("not_found", "No such project");
    return project;
  }

  function allocateInTransaction(
    db: Parameters<Parameters<Store["mutate"]>[3]>[0],
    emit: Parameters<Parameters<Store["mutate"]>[3]>[1],
    raw: AllocateWorkspaceInput,
  ): AllocateWorkspaceResult {
    const input = parseInput(allocateSchema, raw);
    const ttlMs = input.leaseTtlMs ?? defaultLeaseTtlMs;
        const projectRow = db
          .prepare("SELECT body FROM projects WHERE id = ?")
          .get(input.projectId);
        if (!projectRow) fail("not_found", "No such project");
        const project = contracts.project.parse(
          JSON.parse(String(projectRow.body)),
        );

        if (
          project.source.kind === "bookmark" ||
          project.source.kind === "manual"
        ) {
          fail(
            "invalid_input",
            "Project has no local working directory. Link a local folder before allocating a workspace.",
          );
        }

        const canonicalFolder = project.source.canonicalFolder;
        if (
          !project.source.available ||
          !canonicalFolder ||
          !fs.existsSync(canonicalFolder)
        ) {
          fail(
            "invalid_input",
            "Project folder is unavailable on disk. Relink the folder before allocating a workspace.",
          );
        }

        const nowMs = now();
        const expiresAt = new Date(nowMs + ttlMs).toISOString();
        const lease =
          input.mode === "write"
            ? { holder: input.holder, expiresAt }
            : null;

        let effectiveProject = project;
        if (effectiveProject.source.kind === "folder") {
          const canonicalPath = safeRealpath(canonicalFolder) ?? canonicalFolder;
          const git = readGitMetadata(canonicalPath);
          if (git && git.canonicalRoot === canonicalPath) {
            effectiveProject = contracts.project.parse({
              ...effectiveProject,
              revision: effectiveProject.revision + 1,
              source: {
                kind: "git",
                canonicalFolder: git.canonicalRoot,
                repoIdentity: git.repoIdentity,
                available: true,
              },
            });
            db.prepare(
              "UPDATE projects SET revision = ?, body = ? WHERE id = ?",
            ).run(
              effectiveProject.revision,
              JSON.stringify(effectiveProject),
              effectiveProject.id,
            );
            emit(
              "project.changed",
              effectiveProject.id,
              "Detected Git repository for linked project folder",
              { recordId: effectiveProject.id },
            );
          }
        }

        if (effectiveProject.source.kind === "folder") {
          if (input.baseRef) {
            fail(
              "invalid_input",
              "Base branch selection is only supported for Git repositories, not non-Git folders.",
            );
          }

          const existingRows = db
            .prepare("SELECT body FROM workspaces WHERE project_id = ?")
            .all(project.id);
          const existing = existingRows.map((r) =>
            contracts.workspace.parse(JSON.parse(String(r.body))),
          );

          if (input.mode === "write") {
            const conflicting = existing.find(
              (w) =>
                isLeaseActive(w.writerLease, nowMs) &&
                w.writerLease!.holder !== input.holder,
            );
            if (conflicting) {
              fail(
                "denied_scope",
                `Non-Git project already has an active writer lease held by ${conflicting.writerLease!.holder} until ${conflicting.writerLease!.expiresAt}. Only one writer can edit a non-Git folder at a time.`,
              );
            }
          }

          const canonicalPath = safeRealpath(canonicalFolder) ?? canonicalFolder;
          const record = contracts.workspace.parse({
            id: `ws-${makeShortId()}`,
            revision: 0,
            projectId: project.id,
            baseCommit: NON_GIT_SENTINEL,
            branch: NON_GIT_SENTINEL,
            path: canonicalPath,
            writerLease: lease,
          });

          db.prepare("INSERT INTO workspaces VALUES (?, ?, ?, ?)").run(
            record.id,
            record.projectId,
            record.revision,
            JSON.stringify(record),
          );
          emit(
            "workspace.changed",
            project.id,
            input.mode === "write"
              ? "Non-Git workspace writer lease acquired"
              : "Non-Git workspace opened read-only",
            { recordId: record.id },
          );

          return {
            workspace: record,
            isolation: NON_GIT_ISOLATION,
            sourceDirty: false,
            sourceDirtyFiles: [],
            guidance:
              input.mode === "write"
                ? "Non-Git folder edits run directly in the linked folder under an exclusive writer lease. No Git worktree or OS sandbox is active."
                : "Non-Git folder opened for read-only inspection.",
          };
        }

        // Git project: inspect repo without mutating source checkout.
        const inspection = inspectGitRepo(canonicalFolder, input.baseRef);
        if (!inspection.ok) {
          fail("invalid_input", inspection.guidance);
        }

        const shortId = makeShortId();
        const workspaceId = `ws-${shortId}`;
        const branch = `relay/${shortId}`;
        const worktreePath = path.join(worktreesRoot, shortId);

        const created = createGitWorktree(
          inspection.canonicalRoot,
          worktreePath,
          branch,
          inspection.baseCommit,
        );
        if (!created.ok) {
          fail("internal_error", created.error);
        }

        try {
          const record = contracts.workspace.parse({
            id: workspaceId,
            revision: 0,
            projectId: project.id,
            baseCommit: inspection.baseCommit,
            branch,
            path: created.canonicalPath,
            writerLease: lease,
          });

          db.prepare("INSERT INTO workspaces VALUES (?, ?, ?, ?)").run(
            record.id,
            record.projectId,
            record.revision,
            JSON.stringify(record),
          );

          emit(
            "workspace.changed",
            project.id,
            `Allocated Git worktree ${branch} at ${inspection.baseCommit.slice(0, 8)}`,
            { recordId: record.id },
          );

          const guidance = inspection.dirty
            ? `Source checkout has ${inspection.dirtyFiles.length} uncommitted change(s) that were left untouched and are absent from this fresh worktree (based on ${inspection.baseCommit.slice(0, 8)}).`
            : undefined;

          return {
            workspace: record,
            isolation: GIT_WORKTREE_ISOLATION,
            sourceDirty: inspection.dirty,
            sourceDirtyFiles: inspection.dirtyFiles,
            ...(guidance ? { guidance } : {}),
          };
        } catch (error) {
          // Roll back the freshly created empty worktree if DB persistence fails.
          removeCleanGitWorktree(
            inspection.canonicalRoot,
            created.canonicalPath,
            branch,
          );
          throw error;
        }
  }

  function allocate(
    actor: string,
    raw: AllocateWorkspaceInput,
  ): AllocateWorkspaceResult {
    const input = parseInput(allocateSchema, raw);
    return store.mutate(actor, "workspaces.allocate", input, (db, emit) =>
      allocateInTransaction(db, emit, input),
    );
  }

  function renewLease(actor: string, raw: RenewLeaseInput): WorkspaceRecord {
    const input = parseInput(renewSchema, raw);
    const ttlMs = input.leaseTtlMs ?? defaultLeaseTtlMs;

    return store.mutate(actor, "workspaces.renewLease", input, (db, emit) => {
      const row = db
        .prepare("SELECT body FROM workspaces WHERE id = ?")
        .get(input.workspaceId);
      if (!row) fail("not_found", "No such workspace");
      const current = contracts.workspace.parse(JSON.parse(String(row.body)));
      const nowMs = now();

      if (
        isLeaseActive(current.writerLease, nowMs) &&
        current.writerLease!.holder !== input.holder
      ) {
        fail(
          "denied_scope",
          `Workspace lease is currently held by ${current.writerLease!.holder}`,
        );
      }

      if (current.baseCommit === NON_GIT_SENTINEL) {
        const siblings = db
          .prepare(
            "SELECT body FROM workspaces WHERE project_id = ? AND id <> ?",
          )
          .all(current.projectId, current.id)
          .map((r) => contracts.workspace.parse(JSON.parse(String(r.body))));
        const conflicting = siblings.find(
          (w) =>
            isLeaseActive(w.writerLease, nowMs) &&
            w.writerLease!.holder !== input.holder,
        );
        if (conflicting) {
          fail(
            "denied_scope",
            `Non-Git project already has an active writer lease held by ${conflicting.writerLease!.holder}`,
          );
        }
      }

      const updated = contracts.workspace.parse({
        ...current,
        revision: current.revision + 1,
        writerLease: {
          holder: input.holder,
          expiresAt: new Date(nowMs + ttlMs).toISOString(),
        },
      });

      db.prepare("UPDATE workspaces SET revision = ?, body = ? WHERE id = ?").run(
        updated.revision,
        JSON.stringify(updated),
        updated.id,
      );
      emit("workspace.changed", updated.projectId, "Workspace lease renewed", {
        recordId: updated.id,
      });
      return updated;
    });
  }

  function releaseLease(
    actor: string,
    raw: ReleaseLeaseInput,
  ): WorkspaceRecord {
    const input = parseInput(releaseSchema, raw);

    return store.mutate(actor, "workspaces.releaseLease", input, (db, emit) => {
      const row = db
        .prepare("SELECT body FROM workspaces WHERE id = ?")
        .get(input.workspaceId);
      if (!row) fail("not_found", "No such workspace");
      const current = contracts.workspace.parse(JSON.parse(String(row.body)));
      const nowMs = now();

      if (
        isLeaseActive(current.writerLease, nowMs) &&
        current.writerLease!.holder !== input.holder
      ) {
        fail(
          "denied_scope",
          `Cannot release lease held by ${current.writerLease!.holder}`,
        );
      }

      const updated = contracts.workspace.parse({
        ...current,
        revision: current.revision + 1,
        writerLease: null,
      });

      db.prepare("UPDATE workspaces SET revision = ?, body = ? WHERE id = ?").run(
        updated.revision,
        JSON.stringify(updated),
        updated.id,
      );
      emit("workspace.changed", updated.projectId, "Workspace lease released", {
        recordId: updated.id,
      });
      return updated;
    });
  }

  function verifyWorkspace(
    workspaceId: string,
    expectedProjectId: string,
  ): VerifiedWorkspace {
    const workspace = get(workspaceId);
    if (!workspace) fail("not_found", "No such workspace");
    if (workspace.projectId !== expectedProjectId) {
      fail("denied_scope", "Workspace belongs to another project");
    }
    const canonical = safeRealpath(workspace.path);
    if (!canonical || !fs.existsSync(canonical)) {
      fail(
        "invalid_input",
        "Workspace directory no longer exists on disk. Reconcile workspaces or allocate a fresh one.",
      );
    }
    if (canonical !== workspace.path) {
      fail("denied_scope", "Workspace path identity mismatch");
    }
    return {
      workspace,
      cwd: canonical,
      isolation: isolationForWorkspace(workspace),
    };
  }

  function diff(
    workspaceId: string,
    diffOptions?: { maxBytes?: number },
  ): WorkspaceDiff {
    const workspace = get(workspaceId);
    if (!workspace) fail("not_found", "No such workspace");

    if (workspace.baseCommit === NON_GIT_SENTINEL) {
      const contentHash = createHash("sha256")
        .update(`non-git:${workspace.id}`)
        .digest("hex");
      return {
        workspaceId: workspace.id,
        kind: "non-git",
        available: false,
        baseCommit: workspace.baseCommit,
        branch: workspace.branch,
        diff: "",
        files: [],
        commitsAhead: 0,
        contentHash,
        truncated: false,
        guidance:
          "Git diff is unavailable for non-Git folders. Review changes directly in the linked folder.",
      };
    }

    if (!fs.existsSync(workspace.path)) {
      fail(
        "invalid_input",
        "Worktree directory is missing on disk; diff cannot be computed.",
      );
    }

    const result = computeWorktreeDiff(
      workspace.path,
      workspace.baseCommit,
      diffOptions?.maxBytes,
    );

    return {
      workspaceId: workspace.id,
      kind: "git-worktree",
      available: true,
      baseCommit: workspace.baseCommit,
      branch: workspace.branch,
      diff: result.diff,
      files: result.files,
      commitsAhead: result.commitsAhead,
      contentHash: result.contentHash,
      truncated: result.truncated,
    };
  }

  function cleanup(
    actor: string,
    raw: CleanupWorkspaceInput,
  ): CleanupWorkspaceResult {
    const input = parseInput(cleanupSchema, raw);

    return store.mutate(
      actor,
      "workspaces.cleanup",
      input,
      (db, emit): CleanupWorkspaceResult => {
        const row = db
          .prepare("SELECT body FROM workspaces WHERE id = ?")
          .get(input.workspaceId);
        if (!row) fail("not_found", "No such workspace");
        const workspace = contracts.workspace.parse(
          JSON.parse(String(row.body)),
        );
        const nowMs = now();

        if (isLeaseActive(workspace.writerLease, nowMs)) {
          fail(
            "denied_scope",
            `Cannot clean up workspace while writer lease is active for ${workspace.writerLease!.holder}. Release the lease first.`,
          );
        }

        const hasArtifacts = Boolean(
          db
            .prepare("SELECT 1 FROM artifacts WHERE workspace_id = ? LIMIT 1")
            .get(workspace.id),
        );

        const removeDbRow = () => {
          if (!hasArtifacts) {
            db.prepare("DELETE FROM workspaces WHERE id = ?").run(workspace.id);
          }
        };

        if (workspace.baseCommit === NON_GIT_SENTINEL) {
          // Never delete a user's non-Git source folder; only drop Relay's record.
          removeDbRow();
          emit(
            "workspace.changed",
            workspace.projectId,
            "Non-Git workspace record cleaned up (source folder untouched)",
            { recordId: workspace.id },
          );
          return {
            workspaceId: workspace.id,
            cleaned: true,
            retained: false,
            reason: "non_git_record_removed",
            dirtyFiles: [],
            commitsAhead: 0,
          };
        }

        const projectRow = db
          .prepare("SELECT body FROM projects WHERE id = ?")
          .get(workspace.projectId);
        const project = projectRow
          ? contracts.project.parse(JSON.parse(String(projectRow.body)))
          : null;
        const repoRoot = project?.source.canonicalFolder ?? null;

        const state = inspectWorktreeState(workspace.path, workspace.baseCommit);

        if (!state.exists) {
          if (repoRoot) pruneMissingWorktrees(repoRoot);
          removeDbRow();
          emit(
            "workspace.changed",
            workspace.projectId,
            "Removed missing worktree record",
            { recordId: workspace.id },
          );
          return {
            workspaceId: workspace.id,
            cleaned: true,
            retained: false,
            reason: "already_missing_on_disk",
            dirtyFiles: [],
            commitsAhead: 0,
          };
        }

        if (state.dirty || state.commitsAhead > 0) {
          const reason = state.dirty ? "dirty_worktree" : "unmerged_commits";
          return {
            workspaceId: workspace.id,
            cleaned: false,
            retained: true,
            reason,
            dirtyFiles: state.dirtyFiles,
            commitsAhead: state.commitsAhead,
            guidance: state.dirty
              ? `Dirty worktree retained at ${workspace.path} (${state.dirtyFiles.length} uncommitted change(s)). Inspect its diff before manual removal.`
              : `Worktree retained at ${workspace.path} (${state.commitsAhead} commit(s) ahead of ${workspace.baseCommit.slice(0, 8)}). Review or merge before removing.`,
          };
        }

        if (!repoRoot || !fs.existsSync(repoRoot)) {
          return {
            workspaceId: workspace.id,
            cleaned: false,
            retained: true,
            reason: "removal_failed",
            dirtyFiles: [],
            commitsAhead: 0,
            guidance:
              "Source repository folder is unavailable; worktree retained safely.",
          };
        }

        const removed = removeCleanGitWorktree(
          repoRoot,
          workspace.path,
          workspace.branch,
        );
        if (!removed.ok) {
          return {
            workspaceId: workspace.id,
            cleaned: false,
            retained: true,
            reason: "removal_failed",
            dirtyFiles: [],
            commitsAhead: 0,
            guidance: removed.error,
          };
        }

        removeDbRow();
        emit(
          "workspace.changed",
          workspace.projectId,
          `Cleaned up clean worktree ${workspace.branch}`,
          { recordId: workspace.id },
        );
        return {
          workspaceId: workspace.id,
          cleaned: true,
          retained: false,
          reason: "clean_worktree_removed",
          dirtyFiles: [],
          commitsAhead: 0,
        };
      },
    );
  }

  /**
   * Reconciles all persisted workspaces (e.g., on service restart). Never
   * auto-deletes dirty or abandoned worktrees.
   */
  function reconcile(): ReconciledWorkspace[] {
    const nowMs = now();
    return list().map((workspace) => {
      const isolation = isolationForWorkspace(workspace);
      const leaseActive = isLeaseActive(workspace.writerLease, nowMs);
      const abandoned = !leaseActive;

      if (workspace.baseCommit === NON_GIT_SENTINEL) {
        return {
          workspace,
          isolation,
          existsOnDisk: fs.existsSync(workspace.path),
          leaseActive,
          abandoned,
          dirty: false,
          dirtyFiles: [],
          commitsAhead: 0,
          retainedDirty: false,
        };
      }

      const state = inspectWorktreeState(workspace.path, workspace.baseCommit);
      const retainedDirty =
        abandoned && state.exists && (state.dirty || state.commitsAhead > 0);

      return {
        workspace,
        isolation,
        existsOnDisk: state.exists,
        leaseActive,
        abandoned,
        dirty: state.dirty,
        dirtyFiles: state.dirtyFiles,
        commitsAhead: state.commitsAhead,
        retainedDirty,
      };
    });
  }

  return {
    list,
    get,
    getProject,
    allocate,
    allocateInTransaction,
    renewLease,
    releaseLease,
    verifyWorkspace,
    diff,
    cleanup,
    reconcile,
  };
}

export type WorkspaceManager = ReturnType<typeof createWorkspaceManager>;
