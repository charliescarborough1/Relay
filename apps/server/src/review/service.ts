import { randomUUID } from "node:crypto";
import { z } from "zod";
import * as contracts from "@relay/contracts";
import type { Input, Output } from "@relay/contracts";
import { fail } from "../store/errors.ts";
import type { Store } from "../store/index.ts";
import type { WorkspaceDiff, WorkspaceManager } from "../workspaces/index.ts";

export type ArtifactRecord = z.infer<typeof contracts.artifact>;
export type DecisionRecord = z.infer<typeof contracts.decision>;
export type TaskRecord = z.infer<typeof contracts.task>;
export type PlanRecord = z.infer<typeof contracts.plan>;

const DEFAULT_MAX_REVISIONS = 1;

export interface ReviewServiceOptions {
  readonly store: Store;
  readonly workspaces?: WorkspaceManager;
  readonly maxRevisions?: number;
  readonly now?: () => number;
}

export interface ReviewContext {
  readonly task: TaskRecord;
  readonly plan: PlanRecord | null;
  readonly predecessorTaskIds: readonly string[];
  readonly artifacts: readonly ArtifactRecord[];
  readonly candidateDiffs: readonly WorkspaceDiff[];
  readonly revisionCount: number;
  readonly maxRevisions: number;
}

export interface ReviewSubmissionResult {
  readonly task: TaskRecord;
  readonly revisionCount: number;
  readonly escalatedToInbox: boolean;
  readonly decision?: DecisionRecord;
}

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) fail("invalid_input", z.prettifyError(result.error));
  return result.data;
}

export function createReviewService(options: ReviewServiceOptions) {
  const { store, workspaces } = options;
  const maxRevisions = options.maxRevisions ?? DEFAULT_MAX_REVISIONS;
  const now = options.now ?? Date.now;

  /**
   * Assembles the actual candidate artifacts and diffs for a review task.
   * Enforces that ALL prerequisite tasks are accepted before review can start.
   */
  function assembleReviewContext(taskId: string): ReviewContext {
    const snap = store.snapshot();
    const task = snap.tasks.find((t) => t.id === taskId);
    if (!task) fail("not_found", "No such task");

    const unaccepted = task.predecessors.filter((predId) => {
      const pred = snap.tasks.find((t) => t.id === predId);
      return !pred || pred.status !== "accepted";
    });
    if (unaccepted.length > 0) {
      fail(
        "denied_scope",
        `All prerequisites must be accepted before review starts (pending: ${unaccepted.join(", ")})`,
      );
    }

    const relevantTaskIds = new Set([task.id, ...task.predecessors]);
    const relevantAttempts = snap.attempts.filter((a) =>
      relevantTaskIds.has(a.taskId),
    );
    const attemptIds = new Set(relevantAttempts.map((a) => a.id));
    const artifacts = snap.artifacts.filter((a) => attemptIds.has(a.attemptId));

    const candidateDiffs: WorkspaceDiff[] = [];
    if (workspaces) {
      const seenWs = new Set<string>();
      for (const att of relevantAttempts) {
        if (!att.workspaceId || seenWs.has(att.workspaceId)) continue;
        seenWs.add(att.workspaceId);
        try {
          const diff = workspaces.diff(att.workspaceId);
          if (diff.available) candidateDiffs.push(diff);
        } catch {
          // Worktree may have been cleaned up; recorded artifacts still hold hash/diff
        }
      }
    }

    const revisionCount = getRejectionCount(task.id);
    const plan = task.planId
      ? (snap.plans.find((p) => p.id === task.planId) ?? null)
      : null;

    return {
      task,
      plan,
      predecessorTaskIds: [...task.predecessors],
      artifacts,
      candidateDiffs,
      revisionCount,
      maxRevisions,
    };
  }

  function getRejectionCount(taskId: string): number {
    const req = { requestId: `rev-cnt-${randomUUID()}`, taskId };
    return store.mutate<number>(
      "relay-read",
      "review.getRejectionCount",
      req,
      (db) => {
        const row = db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM task_reviews WHERE task_id = ? AND result = 'changes'",
          )
          .get(taskId) as { cnt: number };
        return Number(row.cnt);
      },
    );
  }

  /**
   * Bounded review handler (`POST /tasks/{id}/review`).
   * - Requires all prerequisites accepted before review acceptance.
   * - Leaves a traceable row in `task_reviews` for every decision.
   * - Stops automatic rework after `maxRevisions` rejections and routes the
   *   unresolved issue to Inbox (`decision.requested` + task `blocked`).
   * - Advances a plan to `accepted` once all of its tasks are accepted.
   */
  function submitReview(
    actor: string,
    raw: Input<"POST /tasks/{id}/review">,
  ): ReviewSubmissionResult {
    const input = parse(contracts.routes["POST /tasks/{id}/review"].input, raw);

    return store.mutate(
      actor,
      "POST /tasks/{id}/review",
      input,
      (db, emit): ReviewSubmissionResult => {
        if (db.prepare("SELECT 1 FROM roles WHERE id = ?").get(actor)) {
          fail("denied_scope", "Only the user can review work");
        }

        const taskRow = db
          .prepare("SELECT body FROM tasks WHERE id = ?")
          .get(input.id) as { body: string } | undefined;
        if (!taskRow) fail("not_found", "No such task");
        const before = contracts.task.parse(JSON.parse(taskRow.body));
        if (before.revision !== input.revision) {
          fail("stale_state", `Revision ${input.revision} is stale`);
        }

        // Verify all predecessors are accepted before review acceptance/changes.
        for (const predId of before.predecessors) {
          const predRow = db
            .prepare("SELECT body FROM tasks WHERE id = ?")
            .get(predId) as { body: string } | undefined;
          const pred = predRow
            ? contracts.task.parse(JSON.parse(predRow.body))
            : null;
          if (!pred || pred.status !== "accepted") {
            fail(
              "denied_scope",
              `Prerequisite task '${predId}' must be accepted before reviewing '${before.id}'`,
            );
          }
        }

        const nowIso = new Date(now()).toISOString();

        if (input.result === "accept") {
          const manual = before.execution === "manual" && before.owner === actor;
          let accepted: TaskRecord;
          try {
            accepted = contracts.transition(
              before,
              "accepted",
              manual ? "complete" : "approve",
              actor,
            );
          } catch {
            fail("invalid_input", "Task cannot be accepted in this state");
          }

          db.prepare(
            "UPDATE tasks SET revision = ?, status = ?, body = ? WHERE id = ?",
          ).run(
            accepted.revision,
            accepted.status,
            JSON.stringify(accepted),
            accepted.id,
          );
          db.prepare("INSERT INTO task_reviews VALUES (?, ?, ?, ?, ?, ?)").run(
            accepted.id,
            accepted.revision,
            actor,
            "accept",
            JSON.stringify(input.evidence),
            nowIso,
          );
          emit("task.changed", accepted.projectId, "Task accepted", {
            taskId: accepted.id,
            recordId: accepted.id,
            author: actor,
            activity: true,
          });

          // Unblock dependent tasks whose predecessors are now all accepted.
          const dependents = db
            .prepare(
              "SELECT t.body FROM tasks t JOIN task_dependencies d ON d.task_id = t.id WHERE d.predecessor_id = ?",
            )
            .all(accepted.id)
            .map((r) => contracts.task.parse(JSON.parse(String(r.body))));

          for (const dep of dependents) {
            if (dep.status !== "blocked") continue;
            const allAccepted = dep.predecessors.every((pid) => {
              const pRow = db
                .prepare("SELECT status FROM tasks WHERE id = ?")
                .get(pid) as { status: string } | undefined;
              return pRow?.status === "accepted";
            });
            if (allAccepted) {
              const unblocked = contracts.task.parse({
                ...dep,
                revision: dep.revision + 1,
                status: "ready",
              });
              db.prepare(
                "UPDATE tasks SET revision = ?, status = ?, body = ? WHERE id = ?",
              ).run(
                unblocked.revision,
                unblocked.status,
                JSON.stringify(unblocked),
                unblocked.id,
              );
              emit(
                "task.changed",
                unblocked.projectId,
                `Task unblocked: ${unblocked.title}`,
                { taskId: unblocked.id, recordId: unblocked.id },
              );
            }
          }

          // If all tasks in the plan are accepted, mark the plan accepted.
          if (accepted.planId) {
            const planTasks = db
              .prepare("SELECT status FROM tasks WHERE plan_id = ?")
              .all(accepted.planId) as Array<{ status: string }>;
            if (
              planTasks.length > 0 &&
              planTasks.every(
                (t) => t.status === "accepted" || t.status === "cancelled",
              )
            ) {
              const planRow = db
                .prepare("SELECT body FROM plans WHERE id = ?")
                .get(accepted.planId) as { body: string } | undefined;
              if (planRow) {
                const plan = contracts.plan.parse(JSON.parse(planRow.body));
                const donePlan = contracts.plan.parse({
                  ...plan,
                  revision: plan.revision + 1,
                  status: "accepted",
                });
                db.prepare(
                  "UPDATE plans SET revision = ?, body = ? WHERE id = ?",
                ).run(donePlan.revision, JSON.stringify(donePlan), donePlan.id);
                emit("plan.changed", donePlan.projectId, "Plan accepted", {
                  recordId: donePlan.id,
                  author: actor,
                  activity: true,
                });
              }
            }
          }

          const countRow = db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM task_reviews WHERE task_id = ? AND result = 'changes'",
            )
            .get(accepted.id) as { cnt: number };

          return {
            task: accepted,
            revisionCount: Number(countRow.cnt),
            escalatedToInbox: false,
          };
        }

        // result === "changes"
        if (before.status !== "review") {
          fail("invalid_input", "Task is not in review");
        }

        const priorRow = db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM task_reviews WHERE task_id = ? AND result = 'changes'",
          )
          .get(before.id) as { cnt: number };
        const revisionCount = Number(priorRow.cnt) + 1;
        const limitReached = revisionCount > maxRevisions;

        const nextTask = contracts.task.parse({
          ...before,
          revision: before.revision + 1,
          status: limitReached ? "blocked" : "ready",
        });

        db.prepare(
          "UPDATE tasks SET revision = ?, status = ?, body = ? WHERE id = ?",
        ).run(
          nextTask.revision,
          nextTask.status,
          JSON.stringify(nextTask),
          nextTask.id,
        );
        db.prepare("INSERT INTO task_reviews VALUES (?, ?, ?, ?, ?, ?)").run(
          nextTask.id,
          nextTask.revision,
          actor,
          "changes",
          JSON.stringify(input.evidence),
          nowIso,
        );

        let decision: DecisionRecord | undefined;
        if (limitReached && before.currentAttemptId) {
          decision = contracts.decision.parse({
            id: `dec-rev-${randomUUID().slice(0, 10)}`,
            revision: 0,
            projectId: nextTask.projectId,
            attemptId: before.currentAttemptId,
            actionDigest: `review-limit:${nextTask.id}:rev-${revisionCount}`,
            scope: [...nextTask.scope],
            expiresAt: new Date(now() + 24 * 60 * 60_000).toISOString(),
            response: null,
            resolvingEvent: null,
          });
          db.prepare("INSERT INTO decisions VALUES (?, ?, ?, ?, ?)").run(
            decision.id,
            decision.projectId,
            decision.attemptId,
            decision.revision,
            JSON.stringify(decision),
          );
          emit(
            "decision.requested",
            nextTask.projectId,
            `Review revision limit (${maxRevisions}) reached for ${nextTask.title}; routed to Inbox`,
            {
              taskId: nextTask.id,
              attemptId: before.currentAttemptId,
              decisionId: decision.id,
              author: actor,
              activity: true,
            },
          );
        }

        emit(
          "task.changed",
          nextTask.projectId,
          limitReached
            ? `Review limit (${maxRevisions}) reached; escalated to Inbox`
            : `Changes requested (revision ${revisionCount}/${maxRevisions})`,
          {
            taskId: nextTask.id,
            recordId: nextTask.id,
            author: actor,
            activity: true,
          },
        );

        return {
          task: nextTask,
          revisionCount,
          escalatedToInbox: limitReached,
          ...(decision ? { decision } : {}),
        };
      },
    );
  }

  /** Route-compatible wrapper returning `Output<"POST /tasks/{id}/review">`. */
  function reviewRoute(
    actor: string,
    raw: Input<"POST /tasks/{id}/review">,
  ): Output<"POST /tasks/{id}/review"> {
    return submitReview(actor, raw).task;
  }

  return {
    assembleReviewContext,
    submitReview,
    reviewRoute,
    maxRevisions,
  };
}

export type ReviewService = ReturnType<typeof createReviewService>;
