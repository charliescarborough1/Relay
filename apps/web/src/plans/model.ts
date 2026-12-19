import { validGraph, type delegationRecommendation } from "@relay/contracts";
import type { z } from "zod";
import type { Run } from "../runs/model.ts";
import {
  YOU_OWNER,
  createRequestId,
  type Plan,
  type Role,
  type Task,
} from "../workspace/state.ts";

export type DelegationRecommendation = z.infer<typeof delegationRecommendation>;

export interface PlanStepDraft {
  id: string;
  title: string;
  owner: string;
  criteria: string[];
  predecessors: string[];
  scope: string[];
  outputs: string[];
}

export function computeMaxParallelWidth(steps: readonly PlanStepDraft[]): number {
  if (steps.length === 0) return 0;
  const byId = new Map(steps.map((s) => [s.id, s]));
  const depth = new Map<string, number>();

  function getDepth(id: string, stack = new Set<string>()): number {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (stack.has(id)) return 0;
    const step = byId.get(id);
    if (!step || step.predecessors.length === 0) {
      depth.set(id, 0);
      return 0;
    }
    stack.add(id);
    const d =
      1 +
      Math.max(
        ...step.predecessors.map((pred) =>
          byId.has(pred) ? getDepth(pred, stack) : 0,
        ),
      );
    stack.delete(id);
    depth.set(id, d);
    return d;
  }

  const waveCounts = new Map<number, number>();
  for (const s of steps) {
    const d = getDepth(s.id);
    waveCounts.set(d, (waveCounts.get(d) ?? 0) + 1);
  }
  return Math.max(...waveCounts.values());
}

export function evaluateDelegationClient(params: {
  objective: string;
  steps: readonly PlanStepDraft[];
  roles: readonly Role[];
  activeRoleIds?: readonly string[];
}): DelegationRecommendation {
  const { objective, steps, roles } = params;
  const agentRoles = roles.filter((r) => r.execution !== "manual");
  const activeSet = new Set(
    (params.activeRoleIds ?? []).filter((id) =>
      agentRoles.some((r) => r.id === id),
    ),
  );
  const activeAgentCount =
    activeSet.size > 0 ? activeSet.size : Math.max(agentRoles.length, 1);
  const parallelStepCount = computeMaxParallelWidth(steps);
  const stepCount = Math.max(steps.length, 1);
  const distinctScopes = new Set(
    steps.flatMap((s) => s.scope.map((x) => x.toLowerCase())),
  ).size;

  const objectiveWeight = Math.min(2.0, 0.8 + objective.trim().length / 180);
  const stepTokens = Math.round(1_800 * objectiveWeight);
  const estimatedSingleTokens = 2_400 + stepCount * stepTokens;
  const workers = Math.max(
    1,
    Math.min(activeAgentCount, Math.max(parallelStepCount, 1)),
  );
  const extraWorkers = Math.max(0, workers - 1);
  const estimatedParallelTokens =
    estimatedSingleTokens + extraWorkers * (Math.round(2_400 * 0.65) + 950);
  const tokenOverheadPercent = Math.round(
    ((estimatedParallelTokens - estimatedSingleTokens) /
      Math.max(estimatedSingleTokens, 1)) *
      100,
  );
  const waves = Math.max(1, stepCount - Math.max(0, parallelStepCount - 1));
  const estimatedSpeedup = Number(
    Math.max(1, Math.min(workers, stepCount / waves)).toFixed(2),
  );

  if (activeAgentCount < 2) {
    return {
      mode: "single",
      summary: "Single-agent execution recommended (1 active agent)",
      rationale:
        "Only one agent role is currently active. Running sequentially in one context avoids handoff overhead and keeps token usage minimal.",
      activeAgentCount,
      parallelStepCount,
      estimatedSingleTokens,
      estimatedParallelTokens: estimatedSingleTokens,
      estimatedSpeedup: 1,
      tokenOverheadPercent: 0,
    };
  }

  if (parallelStepCount < 2 || stepCount <= 2) {
    return {
      mode: "single",
      summary: "Single-agent execution recommended (better token efficiency)",
      rationale: `This workload has ${stepCount} step(s) with limited independent branches (${parallelStepCount} parallel). Keeping it with the lead saves ~${Math.max(tokenOverheadPercent, 15)}% tokens by reusing one context window.`,
      activeAgentCount,
      parallelStepCount,
      estimatedSingleTokens,
      estimatedParallelTokens,
      estimatedSpeedup: 1,
      tokenOverheadPercent,
    };
  }

  const worthParallel =
    estimatedSpeedup >= 1.35 &&
    (tokenOverheadPercent <= 45 || distinctScopes >= 2);

  if (worthParallel) {
    return {
      mode: "parallel",
      summary: `Parallel delegation recommended (~${estimatedSpeedup}x faster, +${tokenOverheadPercent}% est. tokens)`,
      rationale: `${activeAgentCount} active agents can run ${parallelStepCount} independent steps concurrently across ${Math.max(distinctScopes, 1)} work stream(s). The ~${estimatedSpeedup}x wall-clock speedup outweighs the ~${tokenOverheadPercent}% context-duplication overhead.`,
      activeAgentCount,
      parallelStepCount,
      estimatedSingleTokens,
      estimatedParallelTokens,
      estimatedSpeedup,
      tokenOverheadPercent,
    };
  }

  return {
    mode: "single",
    summary: `Single-agent execution recommended (saves ~${tokenOverheadPercent}% tokens)`,
    rationale: `Delegating across ${workers} agents adds ~${tokenOverheadPercent}% token overhead for only ~${estimatedSpeedup}x speedup on this workload. Keep it with the lead unless latency is critical.`,
    activeAgentCount,
    parallelStepCount,
    estimatedSingleTokens,
    estimatedParallelTokens,
    estimatedSpeedup,
    tokenOverheadPercent,
  };
}

export function applyDelegationMode(
  steps: PlanStepDraft[],
  mode: "single" | "parallel",
  roles: Role[],
  leadRole?: Role,
): PlanStepDraft[] {
  const leadId = leadRole?.id ?? roles[0]?.id ?? YOU_OWNER;
  if (mode === "single") {
    return steps.map((step, idx) => ({
      ...step,
      owner: leadId,
      predecessors: idx === 0 ? [] : [steps[idx - 1]!.id],
    }));
  }
  const workers = roles.filter(
    (r) => r.execution !== "manual" && r.id !== leadId,
  );
  if (workers.length === 0) return steps;
  return steps.map((step, idx) => {
    // Keep final verification/review step on lead or reviewer if > 2 steps
    if (steps.length >= 3 && idx === steps.length - 1) {
      return {
        ...step,
        owner: leadId,
        predecessors: steps.slice(0, idx).map((s) => s.id),
      };
    }
    const worker = workers[idx % workers.length]!;
    return {
      ...step,
      owner: worker.id,
      predecessors: [],
    };
  });
}

export function createDefaultHybridPlan(
  objective: string,
  roles: Role[],
  leadRole?: Role,
): PlanStepDraft[] {
  const nonLead = roles.filter((r) => r.id !== leadRole?.id);
  const firstOwner = nonLead[0]?.id ?? leadRole?.id ?? YOU_OWNER;
  const secondOwner = nonLead[1]?.id ?? firstOwner;
  const reviewOwner =
    roles.find((r) => r.name.toLowerCase().includes("review"))?.id ??
    leadRole?.id ??
    YOU_OWNER;

  const id1 = createRequestId("step");
  const id2 = createRequestId("step");
  const id3 = createRequestId("step");

  return [
    {
      id: id1,
      title: `Implement · ${objective}`,
      owner: firstOwner,
      criteria: ["Implementation passes unit tests"],
      predecessors: [],
      scope: ["implementation"],
      outputs: ["diff", "test-report"],
    },
    {
      id: id2,
      title: `Interface · ${objective}`,
      owner: secondOwner,
      criteria: ["Interface matches approved workspace"],
      predecessors: [],
      scope: ["ui"],
      outputs: ["diff", "ui-check"],
    },
    {
      id: id3,
      title: `Verify · ${objective}`,
      owner: reviewOwner,
      criteria: ["Combined diff and acceptance checks pass"],
      predecessors: [id1, id2],
      scope: ["review"],
      outputs: ["review-verdict"],
    },
  ];
}

export function validatePlanSteps(
  steps: PlanStepDraft[],
  roles: Role[],
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (steps.length === 0) {
    errors.push("A plan must include at least one step.");
    return { valid: false, errors };
  }

  const validOwners = new Set([...roles.map((r) => r.id), YOU_OWNER]);
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    if (!s.title.trim()) errors.push(`Step ${i + 1} requires a title.`);
    if (!validOwners.has(s.owner)) {
      errors.push(`Step ${i + 1} has an unknown owner.`);
    }
    if (s.criteria.filter((c) => c.trim()).length === 0) {
      errors.push(`Step ${i + 1} requires at least one acceptance criterion.`);
    }
    if (s.outputs.filter((o) => o.trim()).length === 0) {
      errors.push(`Step ${i + 1} requires at least one allowed output.`);
    }
  }

  if (!validGraph(steps)) {
    errors.push("Plan contains a missing or cyclic prerequisite dependency.");
  }

  return { valid: errors.length === 0, errors };
}

export function computePlanFingerprint(
  objective: string,
  steps: PlanStepDraft[],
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

export function deriveBlockedCauses(
  task: Task,
  allTasks: Task[],
  plans: Plan[],
  runs: Run[],
): string[] {
  const causes: string[] = [];

  if (task.planId) {
    const plan = plans.find((p) => p.id === task.planId);
    if (plan?.status === "paused") {
      causes.push("Plan scheduling is paused.");
    } else if (plan?.status === "cancelled") {
      causes.push("Parent plan was cancelled.");
    }
  }

  for (const predId of task.predecessors) {
    const pred = allTasks.find((t) => t.id === predId);
    if (!pred) {
      causes.push(`Missing prerequisite (${predId}).`);
      continue;
    }
    if (pred.status === "cancelled") {
      causes.push(`Prerequisite “${pred.title}” was cancelled.`);
      continue;
    }
    const predRuns = runs.filter((r) => r.taskId === pred.id);
    const latestRun = predRuns[predRuns.length - 1];
    if (
      latestRun &&
      (latestRun.state === "failed" || latestRun.state === "cancelled")
    ) {
      causes.push(
        `Prerequisite “${pred.title}” has a ${latestRun.state} run.`,
      );
      continue;
    }
    if (pred.status !== "accepted") {
      causes.push(
        `Waiting for prerequisite “${pred.title}” (${pred.status}).`,
      );
    }
  }

  return causes;
}
