import { randomUUID } from "node:crypto";
import * as contracts from "@relay/contracts";
import type { Adapter } from "@relay/contracts";
import { fail } from "../store/errors.ts";
import type { Store } from "../store/index.ts";
import type { WorkspaceManager } from "../workspaces/index.ts";
import type { AttemptRecord, RunRecord, RunService, TaskRecord } from "../runs/index.ts";

const DEFAULT_MAX_CONCURRENT_RUNS = 2;
const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

export interface SchedulerOptions {
  readonly store: Store;
  readonly runs: RunService;
  readonly workspaces?: WorkspaceManager;
  readonly providers: ReadonlyMap<string, Adapter>;
  readonly maxConcurrentRuns?: number;
  readonly leaseTtlMs?: number;
  readonly defaultTimeoutMs?: number;
  readonly now?: () => number;
}

export interface ClaimedRun {
  readonly workerId: string;
  readonly run: RunRecord;
  readonly attempt: AttemptRecord;
  readonly task: TaskRecord;
  readonly workspacePath: string | null;
}

export interface ReconciledLostRun {
  readonly runId: string;
  readonly attemptId: string;
  readonly previousPhase: "claimed" | "launching" | "running";
  readonly resolution: "interrupted" | "unknown";
  readonly reason: "restart_before_launch" | "lease_expired" | "timeout";
}

export function createScheduler(options: SchedulerOptions) {
  const { store, runs, workspaces, providers } = options;
  const maxConcurrentRuns =
    options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  /**
   * Atomically claims the next eligible queued run inside one `BEGIN IMMEDIATE`
   * transaction. Guarantees:
   * - Two claims never start the same run (`run_claims.run_id` PRIMARY KEY).
   * - Active claims never exceed `maxConcurrentRuns`.
   * - Cancelled, failed, or unreviewed prerequisites block downstream work.
   * - Workspace leases are bound to the attempt when project trust is isolated.
   */
  function claimNext(workerId: string): ClaimedRun | null {
    if (!workerId.trim()) fail("invalid_input", "workerId is required");

    return store.mutate(
      workerId,
      "scheduler.claimNext",
      { requestId: `claim-${workerId}-${randomUUID()}` },
      (db, emit): ClaimedRun | null => {
        const activeCountRow = db
          .prepare("SELECT COUNT(*) AS cnt FROM run_claims")
          .get() as { cnt: number };
        if (Number(activeCountRow.cnt) >= maxConcurrentRuns) {
          return null;
        }

        const queuedRows = db
          .prepare(
            `SELECT r.body FROM runs r
             LEFT JOIN run_claims c ON c.run_id = r.id
             WHERE c.run_id IS NULL
               AND json_extract(r.body, '$.state') = 'queued'
             ORDER BY r.rowid`,
          )
          .all() as Array<{ body: string }>;

        const nowMs = now();
        const nowIso = new Date(nowMs).toISOString();
        const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();

        for (const row of queuedRows) {
          const run = contracts.run.parse(JSON.parse(row.body));
          const taskRow = db
            .prepare("SELECT body FROM tasks WHERE id = ?")
            .get(run.taskId) as { body: string } | undefined;
          if (!taskRow) continue;
          const task = contracts.task.parse(JSON.parse(taskRow.body));
          if (task.status === "accepted" || task.status === "cancelled") {
            continue;
          }

          // Every predecessor must be accepted before downstream work can claim.
          let prerequisitesReady = true;
          for (const predId of task.predecessors) {
            const predRow = db
              .prepare("SELECT body FROM tasks WHERE id = ?")
              .get(predId) as { body: string } | undefined;
            if (!predRow) {
              prerequisitesReady = false;
              break;
            }
            const pred = contracts.task.parse(JSON.parse(predRow.body));
            if (pred.status !== "accepted") {
              prerequisitesReady = false;
              break;
            }
          }
          if (!prerequisitesReady) continue;

          // Verify no unresolved unknown-outcome attempt exists on this task.
          const taskAttempts = db
            .prepare("SELECT body FROM attempts WHERE task_id = ?")
            .all(task.id)
            .map((a) => contracts.attempt.parse(JSON.parse(String(a.body))));
          if (taskAttempts.some((a) => a.state === "unknown")) {
            continue;
          }

          const latestAttemptId = run.attemptIds[run.attemptIds.length - 1]!;
          const attempt = taskAttempts.find((a) => a.id === latestAttemptId);
          if (!attempt || attempt.state !== "queued") continue;

          // Bind workspace lease to the attempt if project has a local folder & isolated trust.
          let workspaceId = attempt.workspaceId;
          let workspacePath: string | null = null;
          if (workspaces && !workspaceId) {
            const projectRow = db
              .prepare("SELECT body FROM projects WHERE id = ?")
              .get(task.projectId) as { body: string } | undefined;
            if (projectRow) {
              const project = contracts.project.parse(
                JSON.parse(projectRow.body),
              );
              if (
                project.trust === "isolated" &&
                (project.source.kind === "git" ||
                  project.source.kind === "folder") &&
                project.source.available
              ) {
                const allocated = workspaces.allocateInTransaction(db, emit, {
                  requestId: `ws-claim-${attempt.id}`,
                  projectId: project.id,
                  holder: attempt.id,
                  mode: "write",
                  leaseTtlMs: Math.max(
                    leaseTtlMs,
                    attempt.roleVersion.limits.seconds * 1000,
                  ),
                });
                workspaceId = allocated.workspace.id;
                workspacePath = allocated.workspace.path;
              } else if (project.source.canonicalFolder) {
                workspacePath = project.source.canonicalFolder;
              }
            }
          }

          const timeoutMs = Math.min(
            defaultTimeoutMs,
            attempt.roleVersion.limits.seconds * 1000,
          );
          const timeoutAt = new Date(nowMs + timeoutMs).toISOString();

          db.prepare(
            "INSERT INTO run_claims VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          ).run(
            run.id,
            attempt.id,
            workerId,
            "claimed",
            nowIso,
            nowIso,
            leaseExpiresAt,
            timeoutAt,
          );

          const nextRun = contracts.run.parse({
            ...run,
            revision: run.revision + 1,
            state: "starting",
          });
          const nextAttempt = contracts.attempt.parse({
            ...attempt,
            revision: attempt.revision + 1,
            state: "starting",
            lease: { holder: workerId, expiresAt: leaseExpiresAt },
            heartbeat: nowIso,
            workspaceId,
          });
          const nextTask =
            task.status === "ready" || task.status === "draft"
              ? contracts.task.parse({
                  ...task,
                  revision: task.revision + 1,
                  status: "running",
                  currentAttemptId: nextAttempt.id,
                })
              : task;

          db.prepare("UPDATE runs SET revision = ?, body = ? WHERE id = ?").run(
            nextRun.revision,
            JSON.stringify(nextRun),
            nextRun.id,
          );
          db.prepare(
            "UPDATE attempts SET revision = ?, body = ? WHERE id = ?",
          ).run(
            nextAttempt.revision,
            JSON.stringify(nextAttempt),
            nextAttempt.id,
          );
          if (nextTask !== task) {
            db.prepare(
              "UPDATE tasks SET revision = ?, status = ?, body = ? WHERE id = ?",
            ).run(
              nextTask.revision,
              nextTask.status,
              JSON.stringify(nextTask),
              nextTask.id,
            );
          }

          emit("attempt.changed", task.projectId, `Claimed attempt ${attempt.id}`, {
            taskId: task.id,
            attemptId: attempt.id,
            recordId: attempt.id,
            author: workerId,
          });

          return {
            workerId,
            run: nextRun,
            attempt: nextAttempt,
            task: nextTask,
            workspacePath,
          };
        }

        return null;
      },
    );
  }

  function markLaunching(
    workerId: string,
    runId: string,
    attemptId: string,
  ): void {
    const req = { requestId: `launch-${attemptId}-${randomUUID()}`, runId, attemptId };
    store.mutate(
      workerId,
      "scheduler.markLaunching",
      req,
      (db) => {
        const res = db
          .prepare(
            "UPDATE run_claims SET phase = 'launching', heartbeat_at = ? WHERE run_id = ? AND attempt_id = ? AND worker_id = ?",
          )
          .run(new Date(now()).toISOString(), runId, attemptId, workerId);
        if (Number(res.changes) === 0) {
          fail("stale_state", "Claim lost before provider launch");
        }
        return { ok: true };
      },
    );
  }

  function markRunning(
    workerId: string,
    runId: string,
    attemptId: string,
    providerHandle: string,
  ): AttemptRecord {
    const req = {
      requestId: `running-${attemptId}-${randomUUID()}`,
      runId,
      attemptId,
      providerHandle,
    };
    return store.mutate(
      workerId,
      "scheduler.markRunning",
      req,
      (db, emit) => {
        const nowMs = now();
        const nowIso = new Date(nowMs).toISOString();
        const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();
        const res = db
          .prepare(
            "UPDATE run_claims SET phase = 'running', heartbeat_at = ?, lease_expires_at = ? WHERE run_id = ? AND attempt_id = ? AND worker_id = ?",
          )
          .run(nowIso, leaseExpiresAt, runId, attemptId, workerId);
        if (Number(res.changes) === 0) {
          fail("stale_state", "Claim lost before entering running phase");
        }

        const attemptRow = db
          .prepare("SELECT body FROM attempts WHERE id = ?")
          .get(attemptId) as { body: string };
        const attempt = contracts.attempt.parse(JSON.parse(attemptRow.body));
        const runRow = db
          .prepare("SELECT body FROM runs WHERE id = ?")
          .get(runId) as { body: string };
        const run = contracts.run.parse(JSON.parse(runRow.body));
        const taskRow = db
          .prepare("SELECT body FROM tasks WHERE id = ?")
          .get(attempt.taskId) as { body: string };
        const task = contracts.task.parse(JSON.parse(taskRow.body));

        const nextAttempt = contracts.attempt.parse({
          ...attempt,
          revision: attempt.revision + 1,
          providerHandle,
          state: "running",
          startedAt: attempt.startedAt ?? nowIso,
          heartbeat: nowIso,
          lease: { holder: workerId, expiresAt: leaseExpiresAt },
        });
        const nextRun = contracts.run.parse({
          ...run,
          revision: run.revision + 1,
          state: "running",
        });

        db.prepare(
          "UPDATE attempts SET revision = ?, body = ? WHERE id = ?",
        ).run(
          nextAttempt.revision,
          JSON.stringify(nextAttempt),
          nextAttempt.id,
        );
        db.prepare("UPDATE runs SET revision = ?, body = ? WHERE id = ?").run(
          nextRun.revision,
          JSON.stringify(nextRun),
          nextRun.id,
        );
        emit("run.changed", task.projectId, `Run started (${providerHandle})`, {
          taskId: task.id,
          attemptId: attempt.id,
          recordId: run.id,
          author: workerId,
        });
        return nextAttempt;
      },
    );
  }

  function heartbeat(workerId: string, attemptId: string): AttemptRecord {
    const updated = store.mutate(
      workerId,
      "scheduler.heartbeat",
      { requestId: `hb-${attemptId}-${now()}-${randomUUID()}` },
      (db) => {
        const nowMs = now();
        const nowIso = new Date(nowMs).toISOString();
        const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();
        const res = db
          .prepare(
            "UPDATE run_claims SET heartbeat_at = ?, lease_expires_at = ? WHERE attempt_id = ? AND worker_id = ?",
          )
          .run(nowIso, leaseExpiresAt, attemptId, workerId);
        if (Number(res.changes) === 0) {
          fail("stale_state", "Claim is no longer held by this worker");
        }
        const row = db
          .prepare("SELECT body FROM attempts WHERE id = ?")
          .get(attemptId) as { body: string };
        const attempt = contracts.attempt.parse(JSON.parse(row.body));
        const next = contracts.attempt.parse({
          ...attempt,
          revision: attempt.revision + 1,
          heartbeat: nowIso,
          lease: { holder: workerId, expiresAt: leaseExpiresAt },
        });
        db.prepare(
          "UPDATE attempts SET revision = ?, body = ? WHERE id = ?",
        ).run(next.revision, JSON.stringify(next), next.id);
        return next;
      },
    );

    if (updated.workspaceId && workspaces) {
      try {
        workspaces.renewLease(workerId, {
          requestId: `hb-ws-${attemptId}-${now()}`,
          workspaceId: updated.workspaceId,
          holder: attemptId,
          leaseTtlMs,
        });
      } catch {
        // Workspace lease renewal failure surfaces on next verification
      }
    }
    return updated;
  }

  function finishAttempt(
    workerId: string,
    attemptId: string,
    params: {
      state: "succeeded" | "failed" | "interrupted" | "cancelled" | "unknown";
      outcome: string;
      usage?: { tokens: number | null; cost: number | null };
    },
  ): AttemptRecord {
    const req = {
      requestId: `fin-${attemptId}-${params.state}-${randomUUID()}`,
      attemptId,
      ...params,
    };
    const finished = store.mutate<AttemptRecord>(
      workerId,
      "scheduler.finishAttempt",
      req,
      (db, emit) => {
        const attemptRow = db
          .prepare("SELECT body FROM attempts WHERE id = ?")
          .get(attemptId) as { body: string } | undefined;
        if (!attemptRow) fail("not_found", "No such attempt");
        const attempt = contracts.attempt.parse(JSON.parse(attemptRow.body));

        const runRow = db
          .prepare("SELECT body FROM runs WHERE id = ?")
          .get(attempt.runId) as { body: string };
        const run = contracts.run.parse(JSON.parse(runRow.body));

        const taskRow = db
          .prepare("SELECT body FROM tasks WHERE id = ?")
          .get(attempt.taskId) as { body: string };
        const task = contracts.task.parse(JSON.parse(taskRow.body));

        const nowIso = new Date(now()).toISOString();
        const nextAttempt = contracts.attempt.parse({
          ...attempt,
          revision: attempt.revision + 1,
          state: params.state,
          lease: null,
          endedAt: nowIso,
          outcome: params.outcome,
          usage: params.usage ?? attempt.usage,
        });
        const nextRun = contracts.run.parse({
          ...run,
          revision: run.revision + 1,
          state: params.state,
        });

        db.prepare("DELETE FROM run_claims WHERE run_id = ?").run(run.id);
        db.prepare(
          "UPDATE attempts SET revision = ?, body = ? WHERE id = ?",
        ).run(
          nextAttempt.revision,
          JSON.stringify(nextAttempt),
          nextAttempt.id,
        );
        db.prepare("UPDATE runs SET revision = ?, body = ? WHERE id = ?").run(
          nextRun.revision,
          JSON.stringify(nextRun),
          nextRun.id,
        );

        // Process exit alone NEVER marks a task accepted — succeeded moves to review!
        let nextTask = task;
        if (params.state === "succeeded" && task.status === "running") {
          nextTask = contracts.task.parse({
            ...task,
            revision: task.revision + 1,
            status: "review",
          });
          db.prepare(
            "UPDATE tasks SET revision = ?, status = ?, body = ? WHERE id = ?",
          ).run(
            nextTask.revision,
            nextTask.status,
            JSON.stringify(nextTask),
            nextTask.id,
          );
        }

        emit(
          "attempt.changed",
          task.projectId,
          `Attempt ${params.state}: ${params.outcome}`,
          {
            taskId: task.id,
            attemptId: attempt.id,
            recordId: attempt.id,
            author: workerId,
            activity: true,
          },
        );
        return nextAttempt;
      },
    );

    if (finished.workspaceId && workspaces) {
      try {
        workspaces.releaseLease(workerId, {
          requestId: `fin-rel-${attemptId}-${randomUUID()}`,
          workspaceId: finished.workspaceId,
          holder: attemptId,
        });
      } catch {
        // Ignore if already released/expired; dirty worktree is always retained.
      }
    }
    return finished;
  }

  /**
   * Reconciles lost, crashed, or timed-out claims.
   * - `phase === 'claimed'` (crashed between claim and provider launch) ->
   *   `interrupted` (cleanly recoverable without unknown-outcome block).
   * - `phase === 'launching' | 'running'` (crashed/timed out after launch) ->
   *   `unknown` (requires explicit reconciliation before retry).
   */
  function reconcileLostRuns(
    reconcileOptions: { treatAllAsOrphaned?: boolean } = {},
  ): ReconciledLostRun[] {
    const results: ReconciledLostRun[] = [];
    const leasesToRelease: Array<{ workspaceId: string; holder: string }> = [];

    const req = {
      requestId: `reconcile-${now()}-${randomUUID()}`,
      treatAllAsOrphaned: Boolean(reconcileOptions.treatAllAsOrphaned),
    };
    store.mutate(
      "relay-reconciler",
      "scheduler.reconcileLostRuns",
      req,
      (db, emit) => {
        const claims = db
          .prepare(
            "SELECT run_id, attempt_id, worker_id, phase, lease_expires_at, timeout_at FROM run_claims",
          )
          .all() as Array<{
          run_id: string;
          attempt_id: string;
          worker_id: string;
          phase: "claimed" | "launching" | "running";
          lease_expires_at: string;
          timeout_at: string;
        }>;

        const nowMs = now();
        const nowIso = new Date(nowMs).toISOString();

        for (const claim of claims) {
          const timedOut = Date.parse(claim.timeout_at) <= nowMs;
          const leaseExpired = Date.parse(claim.lease_expires_at) <= nowMs;
          if (
            !reconcileOptions.treatAllAsOrphaned &&
            !timedOut &&
            !leaseExpired
          ) {
            continue;
          }

          const resolution: "interrupted" | "unknown" =
            claim.phase === "claimed" ? "interrupted" : "unknown";
          const reason: ReconciledLostRun["reason"] =
            claim.phase === "claimed"
              ? "restart_before_launch"
              : timedOut
                ? "timeout"
                : "lease_expired";

          const attemptRow = db
            .prepare("SELECT body FROM attempts WHERE id = ?")
            .get(claim.attempt_id) as { body: string } | undefined;
          const runRow = db
            .prepare("SELECT body FROM runs WHERE id = ?")
            .get(claim.run_id) as { body: string } | undefined;

          db.prepare("DELETE FROM run_claims WHERE run_id = ?").run(
            claim.run_id,
          );

          if (attemptRow && runRow) {
            const attempt = contracts.attempt.parse(
              JSON.parse(attemptRow.body),
            );
            const run = contracts.run.parse(JSON.parse(runRow.body));
            const taskRow = db
              .prepare("SELECT body FROM tasks WHERE id = ?")
              .get(attempt.taskId) as { body: string };
            const task = contracts.task.parse(JSON.parse(taskRow.body));

            const nextAttempt = contracts.attempt.parse({
              ...attempt,
              revision: attempt.revision + 1,
              state: resolution,
              lease: null,
              endedAt: nowIso,
              outcome:
                resolution === "interrupted"
                  ? "Interrupted between claim and launch; safe to retry"
                  : `Lost run (${reason}) after launch; reconcile before retrying`,
            });
            const nextRun = contracts.run.parse({
              ...run,
              revision: run.revision + 1,
              state: resolution,
            });

            db.prepare(
              "UPDATE attempts SET revision = ?, body = ? WHERE id = ?",
            ).run(
              nextAttempt.revision,
              JSON.stringify(nextAttempt),
              nextAttempt.id,
            );
            db.prepare(
              "UPDATE runs SET revision = ?, body = ? WHERE id = ?",
            ).run(nextRun.revision, JSON.stringify(nextRun), nextRun.id);

            if (attempt.workspaceId) {
              leasesToRelease.push({
                workspaceId: attempt.workspaceId,
                holder: attempt.id,
              });
            }

            emit(
              "attempt.changed",
              task.projectId,
              resolution === "interrupted"
                ? "Recovered interrupted claim before launch"
                : `Marked lost run as unknown (${reason})`,
              {
                taskId: task.id,
                attemptId: attempt.id,
                recordId: attempt.id,
                activity: true,
              },
            );
          }

          results.push({
            runId: claim.run_id,
            attemptId: claim.attempt_id,
            previousPhase: claim.phase,
            resolution,
            reason,
          });
        }
        return results;
      },
    );

    if (workspaces) {
      for (const item of leasesToRelease) {
        try {
          workspaces.releaseLease("relay-reconciler", {
            requestId: `rec-rel-${item.holder}-${randomUUID()}`,
            workspaceId: item.workspaceId,
            holder: item.holder,
          });
        } catch {
          // Dirty tree is retained regardless
        }
      }
    }

    return results;
  }

  /**
   * Executes one claimed run end-to-end against its registered `Adapter`.
   */
  async function executeClaimed(claimed: ClaimedRun): Promise<AttemptRecord> {
    const providerName = claimed.attempt.roleVersion.provider;
    const adapter = providers.get(providerName);
    if (!adapter) {
      return finishAttempt(claimed.workerId, claimed.attempt.id, {
        state: "failed",
        outcome: `Provider '${providerName}' is not registered`,
      });
    }

    const health = await adapter.health();
    if (!health.available) {
      return finishAttempt(claimed.workerId, claimed.attempt.id, {
        state: "failed",
        outcome: health.reason ?? `Provider '${providerName}' is unavailable`,
      });
    }

    markLaunching(claimed.workerId, claimed.run.id, claimed.attempt.id);

    let runningAttempt: AttemptRecord;
    try {
      const handle = await adapter.start(claimed.attempt);
      runningAttempt = markRunning(
        claimed.workerId,
        claimed.run.id,
        claimed.attempt.id,
        handle,
      );
    } catch (error) {
      return finishAttempt(claimed.workerId, claimed.attempt.id, {
        state: "unknown",
        outcome:
          error instanceof Error
            ? `Provider launch failed ambiguously: ${error.message}`
            : "Provider launch failed ambiguously",
      });
    }

    try {
      for await (const ev of adapter.events(runningAttempt)) {
        const providerEventId = `${ev.seq}:${ev.type}:${ev.data.recordId ?? ev.data.decisionId ?? ev.data.summary}`;
        runs.recordProviderEvent(claimed.workerId, {
          attemptId: runningAttempt.id,
          providerEventId,
          type: ev.type,
          summary: ev.data.summary,
          transcriptEntry: `[${ev.type}] ${ev.data.summary}`,
          ...(ev.type === "decision.requested" && ev.data.decisionId
            ? {
                decision: {
                  id: ev.data.decisionId,
                  actionDigest: ev.data.recordId ?? ev.data.decisionId,
                  scope: [...runningAttempt.roleVersion.policy],
                  expiresAt: new Date(now() + 15 * 60_000).toISOString(),
                },
              }
            : {}),
        });
      }

      // Capture reviewable diff artifact if bound to an isolated Git workspace.
      if (runningAttempt.workspaceId && workspaces) {
        const wsDiff = workspaces.diff(runningAttempt.workspaceId);
        if (wsDiff.available && (wsDiff.diff.trim() || wsDiff.files.length > 0)) {
          runs.recordArtifact(claimed.workerId, {
            requestId: `diff-${runningAttempt.id}`,
            workspaceId: runningAttempt.workspaceId,
            attemptId: runningAttempt.id,
            kind: "diff",
            contentHash: wsDiff.contentHash,
            result: wsDiff.diff || JSON.stringify(wsDiff.files),
          });
        }
      }

      const usage = await adapter.usage(runningAttempt).catch(() => ({
        tokens: null,
        cost: null,
      }));

      return finishAttempt(claimed.workerId, runningAttempt.id, {
        state: "succeeded",
        outcome: "Completed and awaiting review",
        usage,
      });
    } catch (error) {
      return finishAttempt(claimed.workerId, runningAttempt.id, {
        state: "unknown",
        outcome:
          error instanceof Error
            ? `Provider stream interrupted: ${error.message}`
            : "Provider stream interrupted",
      });
    }
  }

  return {
    claimNext,
    markLaunching,
    markRunning,
    heartbeat,
    finishAttempt,
    reconcileLostRuns,
    executeClaimed,
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
