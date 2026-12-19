import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import * as contracts from "@relay/contracts";
import type { Input, Output } from "@relay/contracts";
import { fail } from "../store/errors.ts";
import type { Store } from "../store/index.ts";
import {
  buildFallbackPlanSteps,
  buildLeadPlanningPrompt,
  evaluateDelegation,
  parseProviderPlanOutput,
  type DelegationRecommendation,
} from "./advisor.ts";

export type PlanRecord = z.infer<typeof contracts.plan>;
export type StepRecord = z.infer<typeof contracts.step>;
export type TaskRecord = z.infer<typeof contracts.task>;
export type RoleRecord = z.infer<typeof contracts.role>;
export type PlanCommentRecord = z.infer<typeof contracts.planComment>;

const DEFAULT_MAX_STEPS_PER_PLAN = 6;

export interface PlanProviderPromptContext {
  readonly projectId: string;
  readonly projectName: string;
  readonly leadRole: RoleRecord;
  readonly prompt: string;
}

export interface PlannerServiceOptions {
  readonly store: Store;
  readonly maxStepsPerPlan?: number;
  readonly now?: () => number;
  /**
   * Optional hook invoked when a lead agent generates or retries a build plan.
   * Return raw text (containing JSON) from the lead's provider, or null to fall
   * back to Relay's workload-aware local planner.
   */
  readonly generateWithProvider?: (
    context: PlanProviderPromptContext,
  ) => Promise<string | null>;
}

const planControlSchema = z.strictObject({
  requestId: contracts.id,
  id: contracts.id,
  revision: contracts.revision,
});

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );
}

/**
 * Deterministic SHA-256 fingerprint binding a plan's objective and exact steps.
 * Any edit to objective, owners, criteria, predecessors, scope, or outputs
 * changes the fingerprint and invalidates stale approvals.
 */
export function computePlanFingerprint(
  objective: string,
  steps: readonly StepRecord[],
): string {
  return createHash("sha256")
    .update(stableStringify({ objective, steps }))
    .digest("hex");
}

function computeUiPlanFingerprint(
  objective: string,
  steps: readonly StepRecord[],
): string {
  const canonical = JSON.stringify({
    objective: objective.trim(),
    steps: steps.map((s) => ({
      id: s.id,
      title: s.title.trim(),
      owner: s.owner,
      criteria: s.criteria.map((c) => c.trim()).filter(Boolean),
      predecessors: [...s.predecessors].sort(),
      scope: s.scope.map((x) => x.trim()).filter(Boolean),
      outputs: s.outputs.map((o) => o.trim()).filter(Boolean),
    })),
  });
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fp-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) fail("invalid_input", z.prettifyError(result.error));
  return result.data;
}

export function createPlannerService(options: PlannerServiceOptions) {
  const { store, generateWithProvider } = options;
  const maxStepsPerPlan = options.maxStepsPerPlan ?? DEFAULT_MAX_STEPS_PER_PLAN;
  const now = options.now ?? Date.now;

  function resolveProjectContext(projectId: string, explicitLeadRoleId?: string) {
    const snap = store.snapshot();
    const project = snap.projects.find((p) => p.id === projectId);
    if (!project) fail("not_found", "No such project");
    const roles = snap.roles.filter((r) => r.projectId === projectId);
    const preferredLeadId = explicitLeadRoleId ?? project.leadRoleId ?? undefined;
    const leadRole =
      (preferredLeadId
        ? roles.find((r) => r.id === preferredLeadId)
        : undefined) ??
      roles.find((r) => r.name.toLowerCase().includes("lead")) ??
      roles[0];
    if (explicitLeadRoleId && !roles.some((r) => r.id === explicitLeadRoleId)) {
      fail("invalid_input", `Unknown lead role '${explicitLeadRoleId}' for project`);
    }
    const activeRoleIds = new Set<string>();
    for (const s of snap.sessions) {
      if (
        s.projectId === projectId &&
        (s.state === "running" || s.state === "waiting" || s.state === "starting")
      ) {
        activeRoleIds.add(s.roleId);
      }
    }
    for (const a of snap.attempts) {
      if (
        a.roleVersion.projectId === projectId &&
        (a.state === "running" || a.state === "waiting" || a.state === "starting")
      ) {
        activeRoleIds.add(a.roleVersion.id);
      }
    }
    return {
      project,
      roles,
      leadRole,
      activeRoleIds: [...activeRoleIds],
    };
  }

  async function draftPlanWithLead(params: {
    projectId: string;
    objective: string;
    leadRoleId?: string;
    delegationPreference?: "auto" | "single" | "parallel";
    feedback?: string;
    comments?: readonly PlanCommentRecord[];
    previousSteps?: readonly StepRecord[];
  }): Promise<{
    objective: string;
    steps: StepRecord[];
    leadRoleId: string | null;
    delegationMode: "single" | "parallel";
    generationSource: "provider" | "fallback";
    recommendation: DelegationRecommendation;
  }> {
    const ctx = resolveProjectContext(params.projectId, params.leadRoleId);
    const pref = params.delegationPreference ?? "auto";
    const validRoleIds = new Set(ctx.roles.map((r) => r.id));
    const fallbackOwner = ctx.leadRole?.id ?? ctx.roles[0]?.id ?? "you";

    let objective = params.objective.trim();
    let steps: StepRecord[] | null = null;
    let resolvedMode: "single" | "parallel" | undefined;
    let generationSource: "provider" | "fallback" = "fallback";

    if (generateWithProvider && ctx.leadRole) {
      const allComments = [
        ...(params.comments ?? []).map((c) => ({
          author: c.author,
          body: c.body,
        })),
        ...(params.feedback?.trim()
          ? [{ author: "user", body: params.feedback.trim() }]
          : []),
      ];
      const prompt = buildLeadPlanningPrompt({
        projectName: ctx.project.name,
        objective,
        leadRole: ctx.leadRole,
        roles: ctx.roles,
        activeRoleIds: ctx.activeRoleIds,
        delegationPreference: pref,
        comments: allComments,
        previousSteps: params.previousSteps,
      });
      try {
        const raw = await generateWithProvider({
          projectId: ctx.project.id,
          projectName: ctx.project.name,
          leadRole: ctx.leadRole,
          prompt,
        });
        if (raw) {
          const parsed = parseProviderPlanOutput(raw, validRoleIds, fallbackOwner);
          if (parsed && parsed.steps.length <= maxStepsPerPlan) {
            objective = parsed.objective;
            steps = parsed.steps;
            resolvedMode = parsed.delegationMode;
            generationSource = "provider";
          }
        }
      } catch {
        // Fall through to deterministic workload-aware fallback builder.
      }
    }

    if (!steps) {
      const combinedFeedback = [
        ...(params.comments ?? [])
          .filter((c) => c.kind !== "revision")
          .map((c) => c.body),
        params.feedback?.trim() ?? "",
      ]
        .filter(Boolean)
        .join(" | ");
      const fallback = buildFallbackPlanSteps({
        objective,
        roles: ctx.roles,
        leadRole: ctx.leadRole,
        activeRoleIds: ctx.activeRoleIds,
        delegationPreference: pref,
        feedback: combinedFeedback,
      });
      steps = fallback.steps;
      resolvedMode = fallback.resolvedMode;
      generationSource = "fallback";
    }

    const recommendation = evaluateDelegation({
      objective,
      steps,
      roles: ctx.roles,
      activeRoleIds: ctx.activeRoleIds,
    });

    const uniqueOwners = new Set(steps.map((s) => s.owner));
    const delegationMode: "single" | "parallel" =
      resolvedMode ??
      (pref === "single"
        ? "single"
        : pref === "parallel"
          ? "parallel"
          : uniqueOwners.size > 1
            ? "parallel"
            : recommendation.mode);

    return {
      objective,
      steps,
      leadRoleId: ctx.leadRole?.id ?? null,
      delegationMode,
      generationSource,
      recommendation,
    };
  }

  function validateSteps(
    db: Parameters<Parameters<Store["mutate"]>[3]>[0],
    projectId: string,
    steps: readonly StepRecord[],
  ): Map<string, RoleRecord | null> {
    if (steps.length > maxStepsPerPlan) {
      fail(
        "invalid_input",
        `Plan exceeds maximum of ${maxStepsPerPlan} steps (got ${steps.length})`,
      );
    }

    const ids = new Set<string>();
    for (const step of steps) {
      if (ids.has(step.id)) {
        fail("invalid_input", `Duplicate step ID: ${step.id}`);
      }
      ids.add(step.id);
    }

    if (!contracts.validGraph([...steps])) {
      fail("invalid_input", "Plan contains a missing or cyclic dependency");
    }

    const projectRow = db
      .prepare("SELECT body FROM projects WHERE id = ?")
      .get(projectId) as { body: string } | undefined;
    if (!projectRow) fail("not_found", "No such project");
    const project = contracts.project.parse(JSON.parse(projectRow.body));

    const owners = new Map<string, RoleRecord | null>();
    for (const step of steps) {
      if (step.owner === "you") {
        owners.set(step.id, null);
        continue;
      }
      const roleRow = db
        .prepare("SELECT body FROM roles WHERE id = ?")
        .get(step.owner) as { body: string } | undefined;
      if (!roleRow) {
        fail("invalid_input", `Unknown role target '${step.owner}' on step '${step.id}'`);
      }
      const role = contracts.role.parse(JSON.parse(roleRow.body));
      if (role.projectId !== projectId) {
        fail(
          "denied_scope",
          `Role '${role.id}' belongs to another project and cannot own step '${step.id}'`,
        );
      }
      // Enforce workspace/trust boundary for steps declaring write/diff outputs.
      const writesFiles = step.outputs.some((o) =>
        /\b(diff|patch|edit|write|code)\b/i.test(o),
      );
      if (
        writesFiles &&
        role.execution !== "manual" &&
        project.trust === "metadata"
      ) {
        fail(
          "denied_scope",
          `Step '${step.id}' requests file edits, but project trust is metadata-only`,
        );
      }
      owners.set(step.id, role);
    }
    return owners;
  }

  function listPlans(projectId?: string): PlanRecord[] {
    const all = store.snapshot().plans;
    return projectId ? all.filter((p) => p.projectId === projectId) : all;
  }

  function getPlan(planId: string): PlanRecord | undefined {
    return store.snapshot().plans.find((p) => p.id === planId);
  }

  /**
   * Proposes a validated structured plan (`POST /projects/{id}/plans`).
   * Starts no tasks or runs until explicitly approved by the user.
   */
  function proposePlan(
    actor: string,
    raw: Input<"POST /projects/{id}/plans">,
  ): Output<"POST /projects/{id}/plans"> {
    const input = parse(
      contracts.routes["POST /projects/{id}/plans"].input,
      raw,
    );

    return store.mutate(
      actor,
      "POST /projects/{id}/plans",
      input,
      (db, emit) => {
        validateSteps(db, input.id, input.steps);
        const projectRoles = db
          .prepare("SELECT body FROM roles WHERE project_id = ? ORDER BY rowid")
          .all(input.id)
          .map((r) => contracts.role.parse(JSON.parse(String(r.body))));
        const activeRoleIds = db
          .prepare("SELECT body FROM sessions WHERE project_id = ?")
          .all(input.id)
          .map((r) => contracts.session.parse(JSON.parse(String(r.body))))
          .filter(
            (s) =>
              s.state === "running" ||
              s.state === "waiting" ||
              s.state === "starting",
          )
          .map((s) => s.roleId);
        const recommendation =
          input.recommendation ??
          evaluateDelegation({
            objective: input.objective,
            steps: input.steps,
            roles: projectRoles,
            activeRoleIds,
          });
        const uniqueOwners = new Set(input.steps.map((s) => s.owner));
        const plan = contracts.plan.parse({
          id: `plan-${randomUUID().slice(0, 12)}`,
          revision: 0,
          projectId: input.id,
          objective: input.objective,
          steps: input.steps,
          approvalFingerprint: null,
          status: "proposed",
          leadRoleId: input.leadRoleId ?? null,
          delegationMode:
            input.delegationMode ??
            (uniqueOwners.size > 1 ? "parallel" : recommendation.mode),
          generationSource: input.generationSource ?? "manual",
          recommendation,
          comments: input.comments ?? [],
        });

        db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?)").run(
          plan.id,
          plan.projectId,
          plan.revision,
          JSON.stringify(plan),
        );
        emit("plan.changed", plan.projectId, `Plan proposed: ${plan.objective}`, {
          recordId: plan.id,
          author: actor,
          activity: true,
        });
        return plan;
      },
    );
  }

  /**
   * Edits a proposed plan (`PATCH /plans/{id}`).
   * Rejects edits after approval; invalidates any prior preview fingerprint.
   */
  function updatePlan(
    actor: string,
    raw: Input<"PATCH /plans/{id}">,
  ): Output<"PATCH /plans/{id}"> {
    const input = parse(contracts.routes["PATCH /plans/{id}"].input, raw);

    return store.mutate(actor, "PATCH /plans/{id}", input, (db, emit) => {
      const row = db
        .prepare("SELECT body FROM plans WHERE id = ?")
        .get(input.id) as { body: string } | undefined;
      if (!row) fail("not_found", "No such plan");
      const before = contracts.plan.parse(JSON.parse(row.body));

      if (before.revision !== input.revision) {
        fail("stale_state", `Revision ${input.revision} is stale`);
      }
      if (before.status !== "proposed") {
        fail(
          "invalid_input",
          `Cannot edit plan after it is ${before.status}; propose a new revision instead`,
        );
      }

      validateSteps(db, before.projectId, input.steps);

      const projectRoles = db
        .prepare("SELECT body FROM roles WHERE project_id = ? ORDER BY rowid")
        .all(before.projectId)
        .map((r) => contracts.role.parse(JSON.parse(String(r.body))));
      const activeRoleIds = db
        .prepare("SELECT body FROM sessions WHERE project_id = ?")
        .all(before.projectId)
        .map((r) => contracts.session.parse(JSON.parse(String(r.body))))
        .filter(
          (s) =>
            s.state === "running" ||
            s.state === "waiting" ||
            s.state === "starting",
        )
        .map((s) => s.roleId);
      const recommendation =
        input.recommendation ??
        evaluateDelegation({
          objective: input.objective,
          steps: input.steps,
          roles: projectRoles,
          activeRoleIds,
        });

      const next = contracts.plan.parse({
        ...before,
        revision: before.revision + 1,
        objective: input.objective,
        steps: input.steps,
        approvalFingerprint: null,
        leadRoleId:
          input.leadRoleId !== undefined ? input.leadRoleId : before.leadRoleId,
        delegationMode:
          input.delegationMode ?? before.delegationMode ?? recommendation.mode,
        recommendation,
      });

      db.prepare("UPDATE plans SET revision = ?, body = ? WHERE id = ?").run(
        next.revision,
        JSON.stringify(next),
        next.id,
      );
      emit("plan.changed", next.projectId, `Plan updated: ${next.objective}`, {
        recordId: next.id,
        author: actor,
      });
      return next;
    });
  }

  /**
   * Atomically approves an exact plan revision (`POST /plans/{id}/approve`) and
   * materializes its steps into `tasks` + `task_dependencies`.
   */
  function approvePlan(
    actor: string,
    raw: Input<"POST /plans/{id}/approve">,
  ): Output<"POST /plans/{id}/approve"> {
    const input = parse(
      contracts.routes["POST /plans/{id}/approve"].input,
      raw,
    );

    return store.mutate(
      actor,
      "POST /plans/{id}/approve",
      input,
      (db, emit) => {
        // Role identities cannot approve their own plans.
        if (db.prepare("SELECT 1 FROM roles WHERE id = ?").get(actor)) {
          fail("denied_scope", "Only the user can approve a plan");
        }

        const row = db
          .prepare("SELECT body FROM plans WHERE id = ?")
          .get(input.id) as { body: string } | undefined;
        if (!row) fail("not_found", "No such plan");
        const before = contracts.plan.parse(JSON.parse(row.body));

        if (before.revision !== input.revision) {
          fail("stale_state", `Revision ${input.revision} is stale`);
        }
        if (before.status !== "proposed") {
          fail("stale_state", `Plan is already ${before.status}`);
        }

        const expectedFingerprint = computePlanFingerprint(
          before.objective,
          before.steps,
        );
        const uiFingerprint = computeUiPlanFingerprint(
          before.objective,
          before.steps,
        );
        if (
          input.fingerprint !== expectedFingerprint &&
          input.fingerprint !== uiFingerprint
        ) {
          fail(
            "stale_state",
            "Plan changed since preview; approval fingerprint does not match",
          );
        }

        const owners = validateSteps(db, before.projectId, before.steps);

        // Verify none of the step IDs collide with existing tasks.
        for (const step of before.steps) {
          const exists = db
            .prepare("SELECT 1 FROM tasks WHERE id = ?")
            .get(step.id);
          if (exists) {
            fail(
              "invalid_input",
              `Task ID '${step.id}' already exists; use unique step IDs`,
            );
          }
        }

        const approved = contracts.plan.parse({
          ...before,
          revision: before.revision + 1,
          approvalFingerprint: expectedFingerprint,
          status: "approved",
        });

        db.prepare("UPDATE plans SET revision = ?, body = ? WHERE id = ?").run(
          approved.revision,
          JSON.stringify(approved),
          approved.id,
        );

        const insertTask = db.prepare(
          "INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?)",
        );
        const insertEdge = db.prepare(
          "INSERT INTO task_dependencies VALUES (?, ?, ?)",
        );

        for (const step of approved.steps) {
          const role = owners.get(step.id);
          const task = contracts.task.parse({
            ...step,
            revision: 0,
            projectId: approved.projectId,
            planId: approved.id,
            status: step.predecessors.length === 0 ? "ready" : "blocked",
            execution: role ? role.execution : "manual",
            currentAttemptId: null,
          });
          insertTask.run(
            task.id,
            task.projectId,
            task.planId,
            task.revision,
            task.status,
            JSON.stringify(task),
          );
          for (const predId of task.predecessors) {
            insertEdge.run(task.projectId, task.id, predId);
          }
          emit("task.changed", task.projectId, `Task materialized: ${task.title}`, {
            taskId: task.id,
            recordId: task.id,
            author: actor,
          });
        }

        emit("plan.changed", approved.projectId, `Plan approved: ${approved.objective}`, {
          recordId: approved.id,
          author: actor,
          activity: true,
        });

        return approved;
      },
    );
  }

  function rejectPlan(
    actor: string,
    raw: z.input<typeof planControlSchema>,
  ): PlanRecord {
    const input = parse(planControlSchema, raw);
    return store.mutate(actor, "planner.rejectPlan", input, (db, emit) => {
      const row = db
        .prepare("SELECT body FROM plans WHERE id = ?")
        .get(input.id) as { body: string } | undefined;
      if (!row) fail("not_found", "No such plan");
      const before = contracts.plan.parse(JSON.parse(row.body));
      if (before.revision !== input.revision) {
        fail("stale_state", `Revision ${input.revision} is stale`);
      }
      if (before.status !== "proposed") {
        fail("invalid_input", `Only a proposed plan can be rejected (is ${before.status})`);
      }
      const next = contracts.plan.parse({
        ...before,
        revision: before.revision + 1,
        status: "cancelled",
      });
      db.prepare("UPDATE plans SET revision = ?, body = ? WHERE id = ?").run(
        next.revision,
        JSON.stringify(next),
        next.id,
      );
      emit("plan.changed", next.projectId, `Plan rejected: ${next.objective}`, {
        recordId: next.id,
        author: actor,
        activity: true,
      });
      return next;
    });
  }

  function pausePlan(
    actor: string,
    raw: z.input<typeof planControlSchema>,
  ): PlanRecord {
    const input = parse(planControlSchema, raw);
    return store.mutate(actor, "planner.pausePlan", input, (db, emit) => {
      const row = db
        .prepare("SELECT body FROM plans WHERE id = ?")
        .get(input.id) as { body: string } | undefined;
      if (!row) fail("not_found", "No such plan");
      const before = contracts.plan.parse(JSON.parse(row.body));
      if (before.revision !== input.revision) {
        fail("stale_state", `Revision ${input.revision} is stale`);
      }
      if (before.status !== "approved" && before.status !== "running") {
        fail("invalid_input", `Cannot pause a ${before.status} plan`);
      }
      const next = contracts.plan.parse({
        ...before,
        revision: before.revision + 1,
        status: "paused",
      });
      db.prepare("UPDATE plans SET revision = ?, body = ? WHERE id = ?").run(
        next.revision,
        JSON.stringify(next),
        next.id,
      );
      emit("plan.changed", next.projectId, `Plan scheduling paused: ${next.objective}`, {
        recordId: next.id,
        author: actor,
        activity: true,
      });
      return next;
    });
  }

  function resumePlan(
    actor: string,
    raw: z.input<typeof planControlSchema>,
  ): PlanRecord {
    const input = parse(planControlSchema, raw);
    return store.mutate(actor, "planner.resumePlan", input, (db, emit) => {
      const row = db
        .prepare("SELECT body FROM plans WHERE id = ?")
        .get(input.id) as { body: string } | undefined;
      if (!row) fail("not_found", "No such plan");
      const before = contracts.plan.parse(JSON.parse(row.body));
      if (before.revision !== input.revision) {
        fail("stale_state", `Revision ${input.revision} is stale`);
      }
      if (before.status !== "paused") {
        fail("invalid_input", `Only a paused plan can resume (is ${before.status})`);
      }
      const next = contracts.plan.parse({
        ...before,
        revision: before.revision + 1,
        status: "running",
      });
      db.prepare("UPDATE plans SET revision = ?, body = ? WHERE id = ?").run(
        next.revision,
        JSON.stringify(next),
        next.id,
      );
      emit("plan.changed", next.projectId, `Plan scheduling resumed: ${next.objective}`, {
        recordId: next.id,
        author: actor,
        activity: true,
      });
      return next;
    });
  }

  /**
   * Generates a build plan using the project's chosen lead agent (with
   * workload/token-efficiency delegation advice and local fallback) and
   * pushes it to the user as a proposed plan (`POST /projects/{id}/plans/generate`).
   */
  async function generatePlan(
    actor: string,
    raw: Input<"POST /projects/{id}/plans/generate">,
  ): Promise<Output<"POST /projects/{id}/plans/generate">> {
    const input = parse(
      contracts.routes["POST /projects/{id}/plans/generate"].input,
      raw,
    );
    const drafted = await draftPlanWithLead({
      projectId: input.id,
      objective: input.objective,
      leadRoleId: input.leadRoleId,
      delegationPreference: input.delegationMode,
      feedback: input.feedback,
    });

    const initialComments: PlanCommentRecord[] = input.feedback?.trim()
      ? [
          {
            id: `pcmt-${randomUUID().slice(0, 8)}`,
            author: actor || "you",
            body: input.feedback.trim(),
            at: new Date(now()).toISOString(),
            kind: "comment",
          },
        ]
      : [];

    return store.mutate(
      actor,
      "POST /projects/{id}/plans/generate",
      input,
      (db, emit) => {
        validateSteps(db, input.id, drafted.steps);
        const plan = contracts.plan.parse({
          id: `plan-${randomUUID().slice(0, 12)}`,
          revision: 0,
          projectId: input.id,
          objective: drafted.objective,
          steps: drafted.steps,
          approvalFingerprint: null,
          status: "proposed",
          leadRoleId: drafted.leadRoleId,
          delegationMode: drafted.delegationMode,
          generationSource: drafted.generationSource,
          recommendation: drafted.recommendation,
          comments: initialComments,
        });
        db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?)").run(
          plan.id,
          plan.projectId,
          plan.revision,
          JSON.stringify(plan),
        );
        emit(
          "plan.changed",
          plan.projectId,
          `Lead pushed build plan: ${plan.objective}`,
          {
            recordId: plan.id,
            author: drafted.leadRoleId ?? actor,
            activity: true,
          },
        );
        return plan;
      },
    );
  }

  /**
   * Appends a user comment to a proposed build plan (`POST /plans/{id}/comments`).
   */
  function addComment(
    actor: string,
    raw: Input<"POST /plans/{id}/comments">,
  ): Output<"POST /plans/{id}/comments"> {
    const input = parse(
      contracts.routes["POST /plans/{id}/comments"].input,
      raw,
    );
    return store.mutate(
      actor,
      "POST /plans/{id}/comments",
      input,
      (db, emit) => {
        const row = db
          .prepare("SELECT body FROM plans WHERE id = ?")
          .get(input.id) as { body: string } | undefined;
        if (!row) fail("not_found", "No such plan");
        const before = contracts.plan.parse(JSON.parse(row.body));
        if (before.revision !== input.revision) {
          fail("stale_state", `Revision ${input.revision} is stale`);
        }
        if (before.status !== "proposed") {
          fail(
            "invalid_input",
            `Cannot comment on plan after it is ${before.status}`,
          );
        }
        const comment = contracts.planComment.parse({
          id: `pcmt-${randomUUID().slice(0, 8)}`,
          author: actor || "you",
          body: input.body,
          at: new Date(now()).toISOString(),
          kind: input.kind ?? "comment",
        });
        const next = contracts.plan.parse({
          ...before,
          revision: before.revision + 1,
          comments: [...(before.comments ?? []), comment],
        });
        db.prepare("UPDATE plans SET revision = ?, body = ? WHERE id = ?").run(
          next.revision,
          JSON.stringify(next),
          next.id,
        );
        emit(
          "plan.changed",
          next.projectId,
          `Comment added to build plan: ${next.objective}`,
          {
            recordId: next.id,
            author: actor,
            activity: true,
          },
        );
        return next;
      },
    );
  }

  /**
   * Asks the lead agent to regenerate/revise a proposed build plan using
   * accumulated comments and optional new feedback (`POST /plans/{id}/retry`).
   */
  async function retryPlan(
    actor: string,
    raw: Input<"POST /plans/{id}/retry">,
  ): Promise<Output<"POST /plans/{id}/retry">> {
    const input = parse(contracts.routes["POST /plans/{id}/retry"].input, raw);
    const existing = getPlan(input.id);
    if (!existing) fail("not_found", "No such plan");
    if (existing.revision !== input.revision) {
      fail("stale_state", `Revision ${input.revision} is stale`);
    }
    if (existing.status !== "proposed") {
      fail("invalid_input", `Only a proposed plan can be retried (is ${existing.status})`);
    }

    const drafted = await draftPlanWithLead({
      projectId: existing.projectId,
      objective: existing.objective,
      leadRoleId: input.leadRoleId ?? existing.leadRoleId ?? undefined,
      delegationPreference: input.delegationMode ?? "auto",
      feedback: input.feedback,
      comments: existing.comments ?? [],
      previousSteps: existing.steps,
    });

    return store.mutate(actor, "POST /plans/{id}/retry", input, (db, emit) => {
      const row = db
        .prepare("SELECT body FROM plans WHERE id = ?")
        .get(input.id) as { body: string } | undefined;
      if (!row) fail("not_found", "No such plan");
      const before = contracts.plan.parse(JSON.parse(row.body));
      if (before.revision !== input.revision) {
        fail("stale_state", `Revision ${input.revision} is stale`);
      }
      if (before.status !== "proposed") {
        fail("invalid_input", `Only a proposed plan can be retried (is ${before.status})`);
      }

      validateSteps(db, before.projectId, drafted.steps);

      const nextComments: PlanCommentRecord[] = [...(before.comments ?? [])];
      if (input.feedback?.trim()) {
        nextComments.push({
          id: `pcmt-${randomUUID().slice(0, 8)}`,
          author: actor || "you",
          body: input.feedback.trim(),
          at: new Date(now()).toISOString(),
          kind: "retry",
        });
      }
      nextComments.push({
        id: `pcmt-${randomUUID().slice(0, 8)}`,
        author: drafted.leadRoleId ?? "lead",
        body: `Revised plan (${drafted.delegationMode} mode, ${drafted.steps.length} steps, via ${drafted.generationSource}). ${drafted.recommendation.summary}`,
        at: new Date(now()).toISOString(),
        kind: "revision",
      });

      const next = contracts.plan.parse({
        ...before,
        revision: before.revision + 1,
        objective: drafted.objective,
        steps: drafted.steps,
        approvalFingerprint: null,
        leadRoleId: drafted.leadRoleId,
        delegationMode: drafted.delegationMode,
        generationSource: drafted.generationSource,
        recommendation: drafted.recommendation,
        comments: nextComments,
      });

      db.prepare("UPDATE plans SET revision = ?, body = ? WHERE id = ?").run(
        next.revision,
        JSON.stringify(next),
        next.id,
      );
      emit(
        "plan.changed",
        next.projectId,
        `Lead revised build plan: ${next.objective}`,
        {
          recordId: next.id,
          author: drafted.leadRoleId ?? actor,
          activity: true,
        },
      );
      return next;
    });
  }

  return {
    listPlans,
    getPlan,
    computePlanFingerprint,
    proposePlan,
    generatePlan,
    updatePlan,
    addComment,
    retryPlan,
    approvePlan,
    rejectPlan,
    pausePlan,
    resumePlan,
  };
}

export type PlannerService = ReturnType<typeof createPlannerService>;
