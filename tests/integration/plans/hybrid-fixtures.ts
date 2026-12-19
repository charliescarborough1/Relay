import { createHash } from "node:crypto";
import {
  artifact,
  decision,
  event,
  failure,
  plan,
  task,
  transition,
  validGraph,
  type Event,
  type Snapshot,
} from "@relay/contracts";
import type { z } from "zod";
import { createExampleProjectsSnapshot } from "../../fixtures/examples.ts";

type Plan = z.infer<typeof plan>;
type Task = z.infer<typeof task>;
type Artifact = z.infer<typeof artifact>;
type Decision = z.infer<typeof decision>;

function fail(
  code: Parameters<typeof failure.parse>[0],
  message: string,
): never {
  throw Object.assign(new Error(message), failure.parse({ code, message }));
}

export function computePlanFingerprint(
  objective: string,
  steps: Plan["steps"],
): string {
  return (
    "fp-" +
    createHash("sha256")
      .update(JSON.stringify({ objective, steps }))
      .digest("hex")
      .slice(0, 16)
  );
}

/**
 * Offline hybrid planner + review harness modeling R-18 contracts:
 * - Plan proposal, edit-invalidation of approval fingerprint, and atomic task materialization
 * - Mid-run owner takeover & branch pause/resume
 * - Single combined review seeing actual candidate diff/manifest artifacts
 * - Bounded rework limit (maxRevisions) routing unresolved issues to Inbox
 */
export function createHybridPlanHarness(options: {
  seed?: Snapshot;
  maxStepsPerPlan?: number;
  maxRevisions?: number;
} = {}) {
  const maxStepsPerPlan = options.maxStepsPerPlan ?? 6;
  const maxRevisions = options.maxRevisions ?? 1;
  const state: Snapshot = structuredClone(
    options.seed ?? createExampleProjectsSnapshot(),
  );
  const pausedTasks = new Set<string>();
  const reviewRevisions = new Map<string, number>();
  const events: Event[] = [];
  let seq = state.cursor + 1;

  function emit(partial: Omit<Event, "v" | "seq" | "at">): Event {
    const ev = event.parse({
      v: 1,
      seq: seq++,
      at: "2026-12-14T02:00:00Z",
      ...partial,
    });
    events.push(ev);
    state.cursor = ev.seq;
    return ev;
  }

  return {
    state,
    events,
    pausedTasks,

    proposePlan(input: {
      id: string;
      projectId: string;
      objective: string;
      steps: Plan["steps"];
    }): Plan {
      if (input.steps.length > maxStepsPerPlan) {
        fail(
          "invalid_input",
          `Plan exceeds maxStepsPerPlan (${maxStepsPerPlan})`,
        );
      }
      if (!validGraph(input.steps)) {
        fail("invalid_input", "Plan steps contain missing or cyclic dependencies");
      }
      const projectRoles = new Set(
        state.roles
          .filter((r) => r.projectId === input.projectId)
          .map((r) => r.id),
      );
      for (const s of input.steps) {
        if (!projectRoles.has(s.owner)) {
          fail("invalid_input", `Unknown role ${s.owner} for project ${input.projectId}`);
        }
      }
      const fingerprint = computePlanFingerprint(input.objective, input.steps);
      const created = plan.parse({
        id: input.id,
        revision: 0,
        projectId: input.projectId,
        objective: input.objective,
        steps: input.steps,
        approvalFingerprint: fingerprint,
        status: "proposed",
      });
      state.plans.push(created);
      emit({
        type: "plan.changed",
        projectId: input.projectId,
        data: { recordId: created.id, summary: "Plan proposed" },
      });
      return created;
    },

    updatePlan(input: {
      id: string;
      revision: number;
      objective: string;
      steps: Plan["steps"];
    }): Plan {
      const idx = state.plans.findIndex((p) => p.id === input.id);
      if (idx === -1) fail("not_found", `Unknown plan ${input.id}`);
      const current = state.plans[idx]!;
      if (current.revision !== input.revision) {
        fail("stale_state", "Plan revision is stale");
      }
      if (input.steps.length > maxStepsPerPlan || !validGraph(input.steps)) {
        fail("invalid_input", "Invalid updated plan steps");
      }
      const updated = plan.parse({
        ...current,
        revision: current.revision + 1,
        objective: input.objective,
        steps: input.steps,
        approvalFingerprint: computePlanFingerprint(input.objective, input.steps),
        status: "proposed",
      });
      state.plans[idx] = updated;
      emit({
        type: "plan.changed",
        projectId: updated.projectId,
        data: { recordId: updated.id, summary: "Plan updated; old approval invalidated" },
      });
      return updated;
    },

    approvePlan(input: {
      id: string;
      revision: number;
      fingerprint: string;
    }): { plan: Plan; tasks: Task[] } {
      const idx = state.plans.findIndex((p) => p.id === input.id);
      if (idx === -1) fail("not_found", `Unknown plan ${input.id}`);
      const current = state.plans[idx]!;
      if (current.revision !== input.revision) {
        fail("stale_state", "Plan revision is stale");
      }
      if (current.approvalFingerprint !== input.fingerprint) {
        fail("stale_state", "Plan approval fingerprint does not match current revision");
      }
      const approved = plan.parse({
        ...current,
        revision: current.revision + 1,
        status: "approved",
      });
      state.plans[idx] = approved;

      const materialized = approved.steps.map((s) =>
        task.parse({
          ...s,
          revision: 0,
          projectId: approved.projectId,
          planId: approved.id,
          status: s.predecessors.length === 0 ? "ready" : "blocked",
          execution:
            state.roles.find((r) => r.id === s.owner)?.execution ?? "managed",
          currentAttemptId: null,
        }),
      );
      state.tasks.push(...materialized);
      emit({
        type: "plan.changed",
        projectId: approved.projectId,
        data: { recordId: approved.id, summary: "Plan approved and tasks materialized" },
      });
      return { plan: approved, tasks: materialized };
    },

    pauseBranch(taskId: string): Task {
      const idx = state.tasks.findIndex((t) => t.id === taskId);
      if (idx === -1) fail("not_found", `Unknown task ${taskId}`);
      pausedTasks.add(taskId);
      const current = state.tasks[idx]!;
      if (current.status === "ready" || current.status === "running") {
        const blocked = transition(current, "blocked");
        state.tasks[idx] = blocked;
        return blocked;
      }
      return current;
    },

    resumeBranch(taskId: string): Task {
      const idx = state.tasks.findIndex((t) => t.id === taskId);
      if (idx === -1) fail("not_found", `Unknown task ${taskId}`);
      pausedTasks.delete(taskId);
      const current = state.tasks[idx]!;
      if (current.status === "blocked") {
        const ready = transition(current, "ready");
        state.tasks[idx] = ready;
        return ready;
      }
      return current;
    },

    takeoverBranch(taskId: string, newOwner: string): Task {
      const idx = state.tasks.findIndex((t) => t.id === taskId);
      if (idx === -1) fail("not_found", `Unknown task ${taskId}`);
      const current = state.tasks[idx]!;
      const updated = task.parse({
        ...current,
        owner: newOwner,
        revision: current.revision + 1,
        currentAttemptId: null,
      });
      state.tasks[idx] = updated;
      emit({
        type: "task.changed",
        projectId: updated.projectId,
        taskId: updated.id,
        data: { summary: `Task ${updated.id} taken over by ${newOwner}` },
      });
      return updated;
    },

    recordArtifact(input: Artifact): Artifact {
      const parsed = artifact.parse(input);
      state.artifacts.push(parsed);
      emit({
        type: "artifact.created",
        projectId:
          state.tasks.find((t) =>
            state.attempts.some((a) => a.id === parsed.attemptId && a.taskId === t.id),
          )?.projectId ?? state.projects[0]!.id,
        attemptId: parsed.attemptId,
        data: { recordId: parsed.id, summary: `Artifact ${parsed.kind} recorded` },
      });
      return parsed;
    },

    assembleReviewContext(reviewTaskId: string): {
      reviewTask: Task;
      predecessors: Task[];
      artifacts: Artifact[];
    } {
      const reviewTask = state.tasks.find((t) => t.id === reviewTaskId);
      if (!reviewTask) fail("not_found", `Unknown review task ${reviewTaskId}`);

      const predecessors = reviewTask.predecessors.map((pid) => {
        const dep = state.tasks.find((t) => t.id === pid);
        if (!dep) fail("not_found", `Missing predecessor ${pid}`);
        return dep;
      });

      const incomplete = predecessors.filter((p) => p.status !== "accepted");
      if (incomplete.length > 0) {
        fail(
          "stale_state",
          `Cannot review until predecessors are accepted: ${incomplete.map((p) => p.id).join(", ")}`,
        );
      }

      const predAttemptIds = new Set(
        state.attempts
          .filter((a) => predecessors.some((p) => p.id === a.taskId))
          .map((a) => a.id),
      );
      const candidateArtifacts = state.artifacts.filter(
        (art) => predAttemptIds.has(art.attemptId) || art.kind === "diff",
      );

      return {
        reviewTask,
        predecessors,
        artifacts: candidateArtifacts,
      };
    },

    submitReview(input: {
      taskId: string;
      result: "accept" | "changes";
      evidence: string[];
    }): {
      task: Task;
      escalatedDecision?: Decision;
    } {
      const idx = state.tasks.findIndex((t) => t.id === input.taskId);
      if (idx === -1) fail("not_found", `Unknown task ${input.taskId}`);
      const current = state.tasks[idx]!;
      if (current.status !== "review") {
        fail("stale_state", `Task ${current.id} is not in review`);
      }

      if (input.result === "accept") {
        const accepted = transition(current, "accepted", "approve");
        state.tasks[idx] = accepted;
        emit({
          type: "task.changed",
          projectId: accepted.projectId,
          taskId: accepted.id,
          data: { summary: `Review accepted with ${input.evidence.length} evidence items` },
        });
        return { task: accepted };
      }

      const used = reviewRevisions.get(current.id) ?? 0;
      if (used < maxRevisions) {
        reviewRevisions.set(current.id, used + 1);
        const reopened = transition(current, "ready");
        state.tasks[idx] = reopened;
        emit({
          type: "task.changed",
          projectId: reopened.projectId,
          taskId: reopened.id,
          data: { summary: `Review requested changes (revision ${used + 1}/${maxRevisions})` },
        });
        return { task: reopened };
      }

      // Cap exhausted -> route unresolved issue to Inbox via decision.requested
      const escalated = decision.parse({
        id: `dec-review-cap-${current.id}`,
        revision: 0,
        projectId: current.projectId,
        attemptId: current.currentAttemptId ?? `att-review-${current.id}`,
        actionDigest: `sha256:review-cap-${current.id}`,
        scope: current.scope,
        expiresAt: "2027-12-14T00:00:00Z",
        response: null,
        resolvingEvent: null,
      });
      state.decisions.push(escalated);
      emit({
        type: "decision.requested",
        projectId: escalated.projectId,
        taskId: current.id,
        attemptId: escalated.attemptId,
        data: {
          decisionId: escalated.id,
          summary: `Review revision cap (${maxRevisions}) reached; escalates to Inbox`,
        },
      });
      return { task: current, escalatedDecision: escalated };
    },
  };
}
