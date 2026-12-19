import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import * as contracts from "@relay/contracts";
import type { Adapter, Input, Output } from "@relay/contracts";
import { fail } from "../store/errors.ts";
import type { Store } from "../store/index.ts";
import type { WorkspaceManager } from "../workspaces/index.ts";

export type RunRecord = z.infer<typeof contracts.run>;
export type AttemptRecord = z.infer<typeof contracts.attempt>;
export type TaskRecord = z.infer<typeof contracts.task>;
export type RoleRecord = z.infer<typeof contracts.role>;
export type RoleVersionRecord = z.infer<typeof contracts.roleVersion>;
export type ArtifactRecord = z.infer<typeof contracts.artifact>;
export type DecisionRecord = z.infer<typeof contracts.decision>;

const ACTIVE_PROCESS_STATES = new Set([
  "queued",
  "starting",
  "running",
  "waiting",
  "stopping",
]);

export interface RunServiceOptions {
  readonly store: Store;
  readonly workspaces?: WorkspaceManager;
  readonly providers?: ReadonlyMap<string, Adapter>;
  readonly now?: () => number;
}

export interface ReconcileUnknownInput {
  readonly requestId: string;
  readonly attemptId: string;
  readonly resolution: "failed" | "cancelled" | "succeeded";
  readonly note: string;
}

export interface RecordArtifactInput {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly attemptId: string;
  readonly kind: "diff" | "manifest" | "evidence";
  readonly result: string;
  readonly contentHash?: string;
  readonly retainUntil?: string | null;
}

export interface RecordProviderEventInput {
  readonly attemptId: string;
  readonly providerEventId: string;
  readonly type: contracts.Event["type"];
  readonly summary: string;
  readonly decision?: {
    readonly id: string;
    readonly actionDigest: string;
    readonly scope: string[];
    readonly expiresAt: string;
  };
  readonly transcriptEntry?: string;
}

const reconcileSchema = z.strictObject({
  requestId: contracts.id,
  attemptId: contracts.id,
  resolution: z.enum(["failed", "cancelled", "succeeded"]),
  note: contracts.id,
});

const artifactInputSchema = z.strictObject({
  requestId: contracts.id,
  workspaceId: contracts.id,
  attemptId: contracts.id,
  kind: z.enum(["diff", "manifest", "evidence"]),
  result: contracts.id,
  contentHash: contracts.id.optional(),
  retainUntil: contracts.time.nullable().optional(),
});

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) fail("invalid_input", z.prettifyError(result.error));
  return result.data;
}

export function createRunService(options: RunServiceOptions) {
  const { store, workspaces, providers } = options;
  const now = options.now ?? Date.now;

  function findRun(runId: string): RunRecord | undefined {
    return store.snapshot().runs.find((r) => r.id === runId);
  }

  function findAttempt(attemptId: string): AttemptRecord | undefined {
    return store.snapshot().attempts.find((a) => a.id === attemptId);
  }

  function listArtifacts(runId: string): Output<"GET /runs/{id}/artifacts"> {
    const snap = store.snapshot();
    const run = snap.runs.find((r) => r.id === runId);
    if (!run) fail("not_found", "No such run");
    const attemptIds = new Set(run.attemptIds);
    return snap.artifacts.filter((a) => attemptIds.has(a.attemptId));
  }

  /**
   * Starts a durable managed/interactive/local run for a task (`POST /tasks/{id}/runs`).
   * Enforces:
   * - optimistic task revision check
   * - all predecessors accepted (cancelled, failed, or unreviewed blocks downstream)
   * - no unresolved unknown-outcome attempts on this task
   * - no concurrent active run on the same task
   * - immutable roleVersion snapshot bound to the new attempt
   */
  function startRun(
    actor: string,
    raw: Input<"POST /tasks/{id}/runs">,
  ): Output<"POST /tasks/{id}/runs"> {
    const input = parse(contracts.routes["POST /tasks/{id}/runs"].input, raw);

    return store.mutate(actor, "POST /tasks/{id}/runs", input, (db, emit) => {
      const taskRow = db
        .prepare("SELECT body FROM tasks WHERE id = ?")
        .get(input.id) as { body: string } | undefined;
      if (!taskRow) fail("not_found", "No such task");
      const task = contracts.task.parse(JSON.parse(taskRow.body));

      if (task.revision !== input.revision) {
        fail("stale_state", `Revision ${input.revision} is stale`);
      }
      if (task.status === "accepted" || task.status === "cancelled") {
        fail("invalid_input", `Cannot start a run for a ${task.status} task`);
      }

      // Check every predecessor in task_dependencies is accepted.
      for (const predId of task.predecessors) {
        const predRow = db
          .prepare("SELECT body FROM tasks WHERE id = ?")
          .get(predId) as { body: string } | undefined;
        if (!predRow) {
          fail("denied_scope", `Missing prerequisite task ${predId}`);
        }
        const pred = contracts.task.parse(JSON.parse(predRow.body));
        if (pred.status !== "accepted") {
          fail(
            "denied_scope",
            `Prerequisite task ${pred.id} is ${pred.status}; only accepted prerequisites unblock downstream work`,
          );
        }
      }

      // Check existing attempts on this task: block if active or unresolved unknown outcome.
      const existingAttempts = db
        .prepare("SELECT body FROM attempts WHERE task_id = ? ORDER BY rowid")
        .all(task.id)
        .map((r) => contracts.attempt.parse(JSON.parse(String(r.body))));

      const unknownAttempt = existingAttempts.find((a) => a.state === "unknown");
      if (unknownAttempt) {
        fail(
          "denied_scope",
          `Previous attempt ${unknownAttempt.id} has an unknown outcome; reconcile it before retrying`,
        );
      }

      const activeAttempt = existingAttempts.find((a) =>
        ACTIVE_PROCESS_STATES.has(a.state),
      );
      if (activeAttempt) {
        fail(
          "stale_state",
          `Task already has an active attempt (${activeAttempt.id})`,
        );
      }

      if (input.retryOf) {
        const prev = existingAttempts.find((a) => a.id === input.retryOf);
        if (!prev) fail("not_found", "Retry target attempt not found on task");
      }

      // Resolve role and immutable roleVersion snapshot in the same project.
      const roleRow = db
        .prepare("SELECT body FROM roles WHERE id = ?")
        .get(task.owner) as { body: string } | undefined;
      if (!roleRow) {
        fail(
          "invalid_input",
          "Task owner must be a project role to start an agent run",
        );
      }
      const role = contracts.role.parse(JSON.parse(roleRow.body));
      if (role.projectId !== task.projectId) {
        fail("denied_scope", "Task owner role belongs to another project");
      }

      const versionId = `${role.id}@${role.revision}`;
      const versionRow = db
        .prepare("SELECT body FROM role_versions WHERE version_id = ?")
        .get(versionId) as { body: string } | undefined;
      if (!versionRow) {
        fail("internal_error", `Missing immutable role version ${versionId}`);
      }
      const roleVersion = contracts.roleVersion.parse(
        JSON.parse(versionRow.body),
      );

      const nowIso = new Date(now()).toISOString();
      const runId = `run-${randomUUID().slice(0, 12)}`;
      const attemptId = `att-${randomUUID().slice(0, 12)}`;

      const run = contracts.run.parse({
        id: runId,
        revision: 0,
        taskId: task.id,
        execution: input.execution,
        state: "queued",
        attemptIds: [attemptId],
        createdAt: nowIso,
      });

      const attempt = contracts.attempt.parse({
        id: attemptId,
        revision: 0,
        runId: run.id,
        taskId: task.id,
        execution: input.execution,
        roleVersion,
        providerHandle: null,
        state: "queued",
        lease: null,
        heartbeat: null,
        workspaceId: null,
        usage: { tokens: null, cost: null },
        startedAt: null,
        endedAt: null,
        outcome: null,
        retryOf: input.retryOf ?? null,
      });

      const updatedTask = contracts.task.parse({
        ...task,
        revision: task.revision + 1,
        execution: input.execution,
        currentAttemptId: attempt.id,
      });

      db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?)").run(
        run.id,
        run.taskId,
        run.revision,
        JSON.stringify(run),
      );
      db.prepare("INSERT INTO attempts VALUES (?, ?, ?, ?, ?)").run(
        attempt.id,
        attempt.runId,
        attempt.taskId,
        attempt.revision,
        JSON.stringify(attempt),
      );
      db.prepare(
        "UPDATE tasks SET revision = ?, status = ?, body = ? WHERE id = ?",
      ).run(
        updatedTask.revision,
        updatedTask.status,
        JSON.stringify(updatedTask),
        updatedTask.id,
      );

      emit("run.changed", task.projectId, `Run queued for ${task.title}`, {
        taskId: task.id,
        attemptId: attempt.id,
        recordId: run.id,
        author: actor,
        activity: true,
      });
      emit("attempt.changed", task.projectId, "Attempt queued", {
        taskId: task.id,
        attemptId: attempt.id,
        recordId: attempt.id,
        author: actor,
      });

      return run;
    });
  }

  /**
   * Handles run actions (`POST /runs/{id}/actions`):
   * interrupt, cancel, resume, steer, takeover.
   */
  async function actOnRun(
    actor: string,
    raw: Input<"POST /runs/{id}/actions">,
  ): Promise<Output<"POST /runs/{id}/actions">> {
    const input = parse(contracts.routes["POST /runs/{id}/actions"].input, raw);

    let adapterToCall: {
      adapter: Adapter;
      attempt: AttemptRecord;
      action: "interrupt" | "steer";
      context?: string;
    } | null = null;
    let workspaceToRelease: { workspaceId: string; holder: string } | null =
      null;

    const updatedRun = store.mutate(
      actor,
      "POST /runs/{id}/actions",
      input,
      (db, emit) => {
        const runRow = db
          .prepare("SELECT body FROM runs WHERE id = ?")
          .get(input.id) as { body: string } | undefined;
        if (!runRow) fail("not_found", "No such run");
        const run = contracts.run.parse(JSON.parse(runRow.body));
        if (run.revision !== input.revision) {
          fail("stale_state", `Revision ${input.revision} is stale`);
        }

        const taskRow = db
          .prepare("SELECT body FROM tasks WHERE id = ?")
          .get(run.taskId) as { body: string } | undefined;
        if (!taskRow) fail("not_found", "No such task");
        const task = contracts.task.parse(JSON.parse(taskRow.body));

        const latestAttemptId = run.attemptIds[run.attemptIds.length - 1]!;
        const attemptRow = db
          .prepare("SELECT body FROM attempts WHERE id = ?")
          .get(latestAttemptId) as { body: string } | undefined;
        if (!attemptRow) fail("not_found", "No such attempt");
        const attempt = contracts.attempt.parse(JSON.parse(attemptRow.body));

        const nowIso = new Date(now()).toISOString();
        const provider = providers?.get(attempt.roleVersion.provider);

        if (input.action === "cancel" || input.action === "takeover") {
          if (!ACTIVE_PROCESS_STATES.has(run.state)) {
            fail("stale_state", `Run is already ${run.state}`);
          }
          const nextRun = contracts.run.parse({
            ...run,
            revision: run.revision + 1,
            state: "cancelled",
          });
          const nextAttempt = contracts.attempt.parse({
            ...attempt,
            revision: attempt.revision + 1,
            state: "cancelled",
            lease: null,
            endedAt: nowIso,
            outcome:
              input.action === "takeover"
                ? `Taken over by ${actor}`
                : "Cancelled by user",
          });

          db.prepare("DELETE FROM run_claims WHERE run_id = ?").run(run.id);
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

          if (input.action === "takeover") {
            const nextTask = contracts.task.parse({
              ...task,
              revision: task.revision + 1,
              owner: actor,
              execution: "manual",
              status: task.status === "running" || task.status === "waiting" ? "ready" : task.status,
              currentAttemptId: null,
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

          if (attempt.workspaceId && attempt.lease) {
            workspaceToRelease = {
              workspaceId: attempt.workspaceId,
              holder: attempt.id,
            };
          }
          if (provider && attempt.providerHandle) {
            adapterToCall = {
              adapter: provider,
              attempt,
              action: "interrupt",
            };
          }

          emit(
            "run.changed",
            task.projectId,
            input.action === "takeover" ? "Run taken over" : "Run cancelled",
            {
              taskId: task.id,
              attemptId: attempt.id,
              recordId: run.id,
              author: actor,
              activity: true,
            },
          );
          return nextRun;
        }

        if (input.action === "interrupt") {
          if (!ACTIVE_PROCESS_STATES.has(run.state)) {
            fail("stale_state", `Cannot interrupt a ${run.state} run`);
          }
          if (provider && !attempt.roleVersion.capabilities.interrupt) {
            fail("unsupported", "Provider does not support interrupt");
          }
          const nextState = run.state === "queued" ? "cancelled" : "interrupted";
          const nextRun = contracts.run.parse({
            ...run,
            revision: run.revision + 1,
            state: nextState,
          });
          const nextAttempt = contracts.attempt.parse({
            ...attempt,
            revision: attempt.revision + 1,
            state: nextState,
            lease: null,
            endedAt: nowIso,
            outcome: "Interrupted by user",
          });
          db.prepare("DELETE FROM run_claims WHERE run_id = ?").run(run.id);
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
          if (attempt.workspaceId) {
            workspaceToRelease = {
              workspaceId: attempt.workspaceId,
              holder: attempt.id,
            };
          }
          if (provider && attempt.providerHandle) {
            adapterToCall = {
              adapter: provider,
              attempt,
              action: "interrupt",
            };
          }
          emit("run.changed", task.projectId, "Run interrupted", {
            taskId: task.id,
            attemptId: attempt.id,
            recordId: run.id,
            author: actor,
            activity: true,
          });
          return nextRun;
        }

        if (input.action === "steer") {
          if (!input.context?.trim()) {
            fail("invalid_input", "Steer requires non-empty context");
          }
          if (run.state !== "running" && run.state !== "waiting") {
            fail("stale_state", `Cannot steer a ${run.state} run`);
          }
          if (!attempt.roleVersion.capabilities.steer) {
            fail("unsupported", "Provider does not support steering");
          }
          if (provider) {
            adapterToCall = {
              adapter: provider,
              attempt,
              action: "steer",
              context: input.context,
            };
          }
          const nextRun = contracts.run.parse({
            ...run,
            revision: run.revision + 1,
          });
          db.prepare("UPDATE runs SET revision = ?, body = ? WHERE id = ?").run(
            nextRun.revision,
            JSON.stringify(nextRun),
            nextRun.id,
          );
          emit("run.changed", task.projectId, "Steered active run", {
            taskId: task.id,
            attemptId: attempt.id,
            recordId: run.id,
            author: actor,
            activity: true,
          });
          return nextRun;
        }

        // action === "resume"
        if (run.state === "unknown") {
          fail(
            "denied_scope",
            "Run has an unknown outcome; reconcile before resuming",
          );
        }
        if (ACTIVE_PROCESS_STATES.has(run.state)) {
          fail("stale_state", "Run is already active");
        }
        if (!attempt.roleVersion.capabilities.resume) {
          fail("unsupported", "Provider does not support resume");
        }
        const nextAttemptId = `att-${randomUUID().slice(0, 12)}`;
        const nextAttempt = contracts.attempt.parse({
          id: nextAttemptId,
          revision: 0,
          runId: run.id,
          taskId: task.id,
          execution: run.execution,
          roleVersion: attempt.roleVersion,
          providerHandle: attempt.providerHandle,
          state: "queued",
          lease: null,
          heartbeat: null,
          workspaceId: null,
          usage: { tokens: null, cost: null },
          startedAt: null,
          endedAt: null,
          outcome: null,
          retryOf: attempt.id,
        });
        const nextRun = contracts.run.parse({
          ...run,
          revision: run.revision + 1,
          state: "queued",
          attemptIds: [...run.attemptIds, nextAttempt.id],
        });
        db.prepare("INSERT INTO attempts VALUES (?, ?, ?, ?, ?)").run(
          nextAttempt.id,
          nextAttempt.runId,
          nextAttempt.taskId,
          nextAttempt.revision,
          JSON.stringify(nextAttempt),
        );
        db.prepare("UPDATE runs SET revision = ?, body = ? WHERE id = ?").run(
          nextRun.revision,
          JSON.stringify(nextRun),
          nextRun.id,
        );
        emit("run.changed", task.projectId, "Run resumed with new attempt", {
          taskId: task.id,
          attemptId: nextAttempt.id,
          recordId: run.id,
          author: actor,
          activity: true,
        });
        return nextRun;
      },
    );

    if (workspaceToRelease && workspaces) {
      const toRel = workspaceToRelease as { workspaceId: string; holder: string };
      try {
        workspaces.releaseLease(actor, {
          requestId: `rel-${input.requestId}`,
          workspaceId: toRel.workspaceId,
          holder: toRel.holder,
        });
      } catch {
        // Lease may already be expired or released; dirty tree is always retained.
      }
    }

    if (adapterToCall) {
      const call = adapterToCall as {
        adapter: Adapter;
        attempt: AttemptRecord;
        action: "interrupt" | "steer";
        context?: string;
      };
      if (call.action === "interrupt") {
        await call.adapter.interrupt(call.attempt).catch(() => {});
      } else if (call.action === "steer" && call.context) {
        await call.adapter.steer(call.attempt, call.context);
      }
    }

    return updatedRun;
  }

  /**
   * Explicitly reconciles an attempt whose outcome is `unknown` before allowing
   * a retry or downstream continuation.
   */
  function reconcileUnknownAttempt(
    actor: string,
    raw: ReconcileUnknownInput,
  ): AttemptRecord {
    const input = parse(reconcileSchema, raw);
    return store.mutate(
      actor,
      "runs.reconcileUnknown",
      input,
      (db, emit) => {
        const attemptRow = db
          .prepare("SELECT body FROM attempts WHERE id = ?")
          .get(input.attemptId) as { body: string } | undefined;
        if (!attemptRow) fail("not_found", "No such attempt");
        const attempt = contracts.attempt.parse(JSON.parse(attemptRow.body));
        if (attempt.state !== "unknown") {
          fail(
            "invalid_input",
            `Attempt ${attempt.id} is ${attempt.state}, not unknown`,
          );
        }

        const runRow = db
          .prepare("SELECT body FROM runs WHERE id = ?")
          .get(attempt.runId) as { body: string } | undefined;
        if (!runRow) fail("not_found", "No such run");
        const run = contracts.run.parse(JSON.parse(runRow.body));

        const taskRow = db
          .prepare("SELECT body FROM tasks WHERE id = ?")
          .get(attempt.taskId) as { body: string } | undefined;
        if (!taskRow) fail("not_found", "No such task");
        const task = contracts.task.parse(JSON.parse(taskRow.body));

        const nowIso = new Date(now()).toISOString();
        const nextAttempt = contracts.attempt.parse({
          ...attempt,
          revision: attempt.revision + 1,
          state: input.resolution,
          lease: null,
          endedAt: attempt.endedAt ?? nowIso,
          outcome: `Reconciled (${input.resolution}): ${input.note}`,
        });
        const nextRun = contracts.run.parse({
          ...run,
          revision: run.revision + 1,
          state: input.resolution,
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

        // If reconciled as succeeded, move task to review (never directly accepted!).
        if (input.resolution === "succeeded" && task.status !== "review") {
          const nextTask = contracts.task.parse({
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
          `Reconciled unknown attempt as ${input.resolution}`,
          {
            taskId: task.id,
            attemptId: attempt.id,
            recordId: attempt.id,
            author: actor,
            activity: true,
          },
        );
        return nextAttempt;
      },
    );
  }

  function recordArtifact(
    actor: string,
    raw: RecordArtifactInput,
  ): ArtifactRecord {
    const input = parse(artifactInputSchema, raw);
    return store.mutate(actor, "runs.recordArtifact", input, (db, emit) => {
      const attemptRow = db
        .prepare("SELECT body FROM attempts WHERE id = ?")
        .get(input.attemptId) as { body: string } | undefined;
      if (!attemptRow) fail("not_found", "No such attempt");
      const attempt = contracts.attempt.parse(JSON.parse(attemptRow.body));

      const taskRow = db
        .prepare("SELECT body FROM tasks WHERE id = ?")
        .get(attempt.taskId) as { body: string } | undefined;
      if (!taskRow) fail("not_found", "No such task");
      const task = contracts.task.parse(JSON.parse(taskRow.body));

      const contentHash =
        input.contentHash ??
        createHash("sha256").update(input.result).digest("hex");

      const item = contracts.artifact.parse({
        id: `art-${randomUUID().slice(0, 12)}`,
        workspaceId: input.workspaceId,
        attemptId: input.attemptId,
        kind: input.kind,
        contentHash,
        result: input.result,
        retainUntil: input.retainUntil ?? null,
      });

      db.prepare("INSERT INTO artifacts VALUES (?, ?, ?, ?)").run(
        item.id,
        item.workspaceId,
        item.attemptId,
        JSON.stringify(item),
      );
      emit("artifact.created", task.projectId, `Created ${item.kind} artifact`, {
        taskId: task.id,
        attemptId: attempt.id,
        recordId: item.id,
        author: actor,
      });
      return item;
    });
  }

  /**
   * Records a provider event idempotently using `provider_events`.
   * A repeated `(attemptId, providerEventId)` is a no-op and never duplicates
   * tasks, approvals, or durable events.
   * Also rejects permission requests if the role revision changed after the
   * attempt snapshotted `roleVersion`.
   */
  function recordProviderEvent(
    actor: string,
    input: RecordProviderEventInput,
  ): { deduplicated: boolean; decision?: DecisionRecord } {
    return store.mutate(
      actor,
      "runs.providerEvent",
      {
        requestId: `pe-${randomUUID()}`,
        ...input,
      },
      (db, emit) => {
        const seen = db
          .prepare(
            "SELECT 1 FROM provider_events WHERE attempt_id = ? AND provider_event_id = ?",
          )
          .get(input.attemptId, input.providerEventId);
        if (seen) return { deduplicated: true };

        const attemptRow = db
          .prepare("SELECT body FROM attempts WHERE id = ?")
          .get(input.attemptId) as { body: string } | undefined;
        if (!attemptRow) fail("not_found", "No such attempt");
        const attempt = contracts.attempt.parse(JSON.parse(attemptRow.body));

        const taskRow = db
          .prepare("SELECT body FROM tasks WHERE id = ?")
          .get(attempt.taskId) as { body: string } | undefined;
        if (!taskRow) fail("not_found", "No such task");
        const task = contracts.task.parse(JSON.parse(taskRow.body));

        const nowIso = new Date(now()).toISOString();
        db.prepare("INSERT INTO provider_events VALUES (?, ?, ?)").run(
          attempt.id,
          input.providerEventId,
          nowIso,
        );

        let createdDecision: DecisionRecord | undefined;
        if (input.decision) {
          // Verify the role has not changed since attempt started (stale permission check).
          const currentRoleRow = db
            .prepare("SELECT revision FROM roles WHERE id = ?")
            .get(attempt.roleVersion.id) as { revision: number } | undefined;
          if (
            !currentRoleRow ||
            Number(currentRoleRow.revision) !== attempt.roleVersion.revision
          ) {
            fail(
              "denied_scope",
              "Role changed after attempt started; stale permission request invalidated",
            );
          }

          createdDecision = contracts.decision.parse({
            id: input.decision.id,
            revision: 0,
            projectId: task.projectId,
            attemptId: attempt.id,
            actionDigest: input.decision.actionDigest,
            scope: input.decision.scope,
            expiresAt: input.decision.expiresAt,
            response: null,
            resolvingEvent: null,
          });
          db.prepare("INSERT INTO decisions VALUES (?, ?, ?, ?, ?)").run(
            createdDecision.id,
            createdDecision.projectId,
            createdDecision.attemptId,
            createdDecision.revision,
            JSON.stringify(createdDecision),
          );
          emit("decision.requested", task.projectId, input.summary, {
            taskId: task.id,
            attemptId: attempt.id,
            decisionId: createdDecision.id,
            activity: true,
          });
        } else {
          emit(input.type, task.projectId, input.summary, {
            taskId: task.id,
            attemptId: attempt.id,
            recordId: attempt.id,
          });
        }

        if (input.transcriptEntry) {
          const existing = db
            .prepare(
              "SELECT entries FROM attempt_transcripts WHERE attempt_id = ?",
            )
            .get(attempt.id) as { entries: string } | undefined;
          const entries: string[] = existing
            ? (JSON.parse(existing.entries) as string[])
            : [];
          entries.push(input.transcriptEntry);
          db.prepare(
            `INSERT INTO attempt_transcripts VALUES (?, ?, ?, ?)
             ON CONFLICT (attempt_id) DO UPDATE SET summary = excluded.summary, entries = excluded.entries, updated_at = excluded.updated_at`,
          ).run(
            attempt.id,
            input.summary,
            JSON.stringify(entries.slice(-200)),
            nowIso,
          );
        }

        return { deduplicated: false, decision: createdDecision };
      },
    );
  }

  function getTranscript(
    attemptId: string,
  ): { summary: string; entries: string[]; updatedAt: string } | null {
    const req = { requestId: `tr-${randomUUID()}`, attemptId };
    const row = store.mutate<
      { summary: string; entries: string; updated_at: string } | null
    >(
      "relay-read",
      "runs.getTranscript",
      req,
      (db) =>
        (db
          .prepare(
            "SELECT summary, entries, updated_at FROM attempt_transcripts WHERE attempt_id = ?",
          )
          .get(attemptId) as
          | { summary: string; entries: string; updated_at: string }
          | undefined) ?? null,
    );
    if (!row) return null;
    return {
      summary: row.summary,
      entries: JSON.parse(row.entries) as string[],
      updatedAt: row.updated_at,
    };
  }

  return {
    findRun,
    findAttempt,
    listArtifacts,
    startRun,
    actOnRun,
    reconcileUnknownAttempt,
    recordArtifact,
    recordProviderEvent,
    getTranscript,
  };
}

export type RunService = ReturnType<typeof createRunService>;
