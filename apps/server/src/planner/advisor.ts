import { randomUUID } from "node:crypto";
import type { z } from "zod";
import * as contracts from "@relay/contracts";

export type StepRecord = z.infer<typeof contracts.step>;
export type RoleRecord = z.infer<typeof contracts.role>;
export type DelegationRecommendation = z.infer<
  typeof contracts.delegationRecommendation
>;

const BASE_CONTEXT_TOKENS = 2_400;
const PER_STEP_WORK_TOKENS = 1_800;
const COORDINATION_HANDOFF_TOKENS = 950;

/**
 * Computes the maximum number of steps that can execute concurrently in a DAG
 * (largest topological wave width).
 */
export function computeMaxParallelWidth(steps: readonly StepRecord[]): number {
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

/**
 * Evaluates workload, DAG parallelism, active agents, and token efficiency
 * to recommend either single-agent or parallel delegated execution.
 */
export function evaluateDelegation(params: {
  objective: string;
  steps: readonly StepRecord[];
  roles: readonly RoleRecord[];
  activeRoleIds?: readonly string[];
}): DelegationRecommendation {
  const { objective, steps, roles } = params;
  const agentRoles = roles.filter((r) => r.execution !== "manual");
  const activeSet = new Set(
    (params.activeRoleIds ?? []).filter((id) =>
      agentRoles.some((r) => r.id === id),
    ),
  );
  // Active agents = roles with live sessions, or all non-manual roles if none have live sessions yet.
  const activeAgentCount =
    activeSet.size > 0 ? activeSet.size : Math.max(agentRoles.length, 1);

  const parallelStepCount = computeMaxParallelWidth(steps);
  const stepCount = Math.max(steps.length, 1);

  // Estimate workload weight from objective length + step count + distinct scopes.
  const distinctScopes = new Set(
    steps.flatMap((s) => s.scope.map((x) => x.toLowerCase())),
  ).size;
  const objectiveWeight = Math.min(2.0, 0.8 + objective.trim().length / 180);
  const stepTokens = Math.round(PER_STEP_WORK_TOKENS * objectiveWeight);

  // Single agent pays base context once + all steps sequentially.
  const estimatedSingleTokens =
    BASE_CONTEXT_TOKENS + stepCount * stepTokens;

  // Parallel delegation: effective worker count bounded by active agents and DAG width.
  const workers = Math.max(
    1,
    Math.min(activeAgentCount, Math.max(parallelStepCount, 1)),
  );
  const extraWorkers = Math.max(0, workers - 1);
  const estimatedParallelTokens =
    estimatedSingleTokens +
    extraWorkers * (Math.round(BASE_CONTEXT_TOKENS * 0.65) + COORDINATION_HANDOFF_TOKENS);

  const tokenOverheadPercent = Math.round(
    ((estimatedParallelTokens - estimatedSingleTokens) /
      Math.max(estimatedSingleTokens, 1)) *
      100,
  );

  // Critical path length in waves determines speedup.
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
      summary: `Single-agent execution recommended (better token efficiency)`,
      rationale: `This workload has ${stepCount} step(s) with limited independent branches (${parallelStepCount} parallel). Keeping it with the lead saves ~${Math.max(tokenOverheadPercent, 15)}% tokens by reusing one context window.`,
      activeAgentCount,
      parallelStepCount,
      estimatedSingleTokens,
      estimatedParallelTokens,
      estimatedSpeedup: 1,
      tokenOverheadPercent,
    };
  }

  // Recommend parallel when speedup outweighs token overhead (or distinct scopes benefit from specialization).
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

/**
 * Deterministic workload-aware build plan generator used when the lead
 * provider is unavailable, interactive-only, or returns non-JSON output.
 */
export function buildFallbackPlanSteps(params: {
  objective: string;
  roles: readonly RoleRecord[];
  leadRole?: RoleRecord;
  activeRoleIds?: readonly string[];
  delegationPreference?: "auto" | "single" | "parallel";
  feedback?: string;
}): { steps: StepRecord[]; resolvedMode: "single" | "parallel" } {
  const { objective, roles, leadRole, feedback } = params;
  const trimmed = objective.trim();
  const feedbackTrimmed = feedback?.trim() ?? "";

  const agentRoles = roles.filter((r) => r.execution !== "manual");
  const activeSet = new Set(params.activeRoleIds ?? []);
  const prioritizedWorkers = [
    ...agentRoles.filter((r) => r.id !== leadRole?.id && activeSet.has(r.id)),
    ...agentRoles.filter((r) => r.id !== leadRole?.id && !activeSet.has(r.id)),
  ];

  const leadOwner = leadRole?.id ?? agentRoles[0]?.id ?? "you";
  const reviewerRole =
    roles.find(
      (r) =>
        r.id !== leadOwner &&
        /\b(review|qa|test|verify)\b/i.test(r.name),
    ) ?? leadRole;

  // Detect if feedback explicitly asks for single or parallel
  const pref = params.delegationPreference ?? "auto";
  const feedbackWantsSingle =
    /\b(single|one agent|no delegation|sequential|save tokens)\b/i.test(
      feedbackTrimmed,
    );
  const feedbackWantsParallel =
    /\b(parallel|delegate|split|multiple agents)\b/i.test(feedbackTrimmed);

  const canDelegate = prioritizedWorkers.length >= 1 && agentRoles.length >= 2;
  const isSmallTask =
    trimmed.length < 48 &&
    !/\b(and|plus|with|ui|frontend|backend|api|tests?|docs?)\b/i.test(trimmed);

  let resolvedMode: "single" | "parallel";
  if (pref === "single" || (pref === "auto" && feedbackWantsSingle)) {
    resolvedMode = "single";
  } else if (
    pref === "parallel" ||
    (pref === "auto" && feedbackWantsParallel && canDelegate)
  ) {
    resolvedMode = canDelegate ? "parallel" : "single";
  } else {
    resolvedMode = canDelegate && !isSmallTask ? "parallel" : "single";
  }

  const extraCriterion = feedbackTrimmed
    ? `Address user feedback: ${feedbackTrimmed.slice(0, 140)}`
    : null;

  const makeId = () => `step-${randomUUID().slice(0, 8)}`;

  if (resolvedMode === "single") {
    const id1 = makeId();
    const id2 = makeId();
    return {
      resolvedMode,
      steps: [
        {
          id: id1,
          title: `Implement · ${trimmed}`,
          owner: leadOwner,
          criteria: [
            "Implementation meets objective requirements",
            ...(extraCriterion ? [extraCriterion] : []),
          ],
          predecessors: [],
          scope: ["implementation"],
          outputs: ["diff", "summary"],
        },
        {
          id: id2,
          title: `Verify & test · ${trimmed}`,
          owner: leadOwner,
          criteria: [
            "Automated tests and typechecks pass",
            "Changes reviewed against acceptance criteria",
          ],
          predecessors: [id1],
          scope: ["verification"],
          outputs: ["test-report", "review-verdict"],
        },
      ],
    };
  }

  // Parallel delegated plan: split independent work streams across active workers, then integrate/verify.
  const workerA = prioritizedWorkers[0]?.id ?? leadOwner;
  const workerB = prioritizedWorkers[1]?.id ?? leadOwner;
  const id1 = makeId();
  const id2 = makeId();
  const id3 = makeId();

  const mentionsUi = /\b(ui|frontend|page|panel|dialog|component|web|css)\b/i.test(
    `${trimmed} ${feedbackTrimmed}`,
  );
  const streamATitle = mentionsUi
    ? `Core logic & API · ${trimmed}`
    : `Primary implementation · ${trimmed}`;
  const streamBTitle = mentionsUi
    ? `UI & client integration · ${trimmed}`
    : `Tests & supporting modules · ${trimmed}`;
  const streamBScope = mentionsUi ? ["ui"] : ["tests"];
  const streamBOutputs = mentionsUi ? ["diff", "ui-check"] : ["diff", "test-report"];

  return {
    resolvedMode,
    steps: [
      {
        id: id1,
        title: streamATitle,
        owner: workerA,
        criteria: [
          "Core implementation compiles and passes unit checks",
          ...(extraCriterion ? [extraCriterion] : []),
        ],
        predecessors: [],
        scope: ["implementation"],
        outputs: ["diff", "test-report"],
      },
      {
        id: id2,
        title: streamBTitle,
        owner: workerB,
        criteria: [
          mentionsUi
            ? "UI matches workspace design and handles edge cases"
            : "Test suite covers new behavior and edge cases",
          ...(extraCriterion ? [extraCriterion] : []),
        ],
        predecessors: [],
        scope: streamBScope,
        outputs: streamBOutputs,
      },
      {
        id: id3,
        title: `Integrate & verify · ${trimmed}`,
        owner: reviewerRole?.id ?? leadOwner,
        criteria: [
          "Combined changes pass full test suite and build",
          "Objective and user feedback are satisfied",
        ],
        predecessors: [id1, id2],
        scope: ["review"],
        outputs: ["review-verdict"],
      },
    ],
  };
}

export function buildLeadPlanningPrompt(params: {
  projectName: string;
  objective: string;
  leadRole: RoleRecord;
  roles: readonly RoleRecord[];
  activeRoleIds: readonly string[];
  delegationPreference: "auto" | "single" | "parallel";
  comments: readonly { author: string; body: string }[];
  previousSteps?: readonly StepRecord[];
}): string {
  const roleLines = params.roles.map((r) => {
    const active = params.activeRoleIds.includes(r.id) ? "active" : "idle";
    const isLead = r.id === params.leadRole.id ? " (LEAD)" : "";
    return `- id="${r.id}" name="${r.name}"${isLead} provider=${r.provider} execution=${r.execution} status=${active}`;
  });

  const commentLines =
    params.comments.length > 0
      ? `\nUser comments / revision feedback:\n${params.comments
          .map((c) => `- ${c.author}: ${c.body}`)
          .join("\n")}`
      : "";

  const prevLines =
    params.previousSteps && params.previousSteps.length > 0
      ? `\nPrevious plan steps:\n${JSON.stringify(params.previousSteps)}`
      : "";

  return [
    `You are the Lead Agent (${params.leadRole.name}) for project "${params.projectName}".`,
    `Create a concise, executable build plan (max 6 steps) for the objective below.`,
    `Objective: ${params.objective}`,
    `Delegation preference: ${params.delegationPreference} (if "parallel" or "auto" with multiple active agents and independent work, split independent steps across available role IDs; if "single" or small workload, keep steps sequential on the lead role for token efficiency).`,
    `Available roles:\n${roleLines.join("\n")}`,
    prevLines,
    commentLines,
    `Respond ONLY with valid JSON matching:`,
    `{"objective": string, "delegationMode": "single" | "parallel", "steps": [{"id": string, "title": string, "owner": "<role-id or you>", "criteria": [string], "predecessors": [string], "scope": [string], "outputs": [string]}]}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const providerPlanSchema = contracts.plan.pick({
  objective: true,
  steps: true,
}).extend({
  delegationMode: contracts.plan.shape.delegationMode,
});

export function parseProviderPlanOutput(
  rawText: string,
  validRoleIds: ReadonlySet<string>,
  fallbackOwner: string,
): {
  objective: string;
  delegationMode?: "single" | "parallel";
  steps: StepRecord[];
} | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const json = JSON.parse(candidate.slice(start, end + 1)) as Record<
      string,
      unknown
    >;
    if (Array.isArray(json.steps)) {
      // Normalize owner IDs and make step IDs unique to avoid task ID collisions.
      const idMap = new Map<string, string>();
      const rawSteps = json.steps as Record<string, unknown>[];
      for (const s of rawSteps) {
        if (typeof s.id === "string" && s.id.trim()) {
          idMap.set(s.id, `step-${randomUUID().slice(0, 8)}`);
        }
      }
      json.steps = rawSteps.map((s) => {
        const oldId = typeof s.id === "string" ? s.id : "";
        const owner =
          typeof s.owner === "string" &&
          (s.owner === "you" || validRoleIds.has(s.owner))
            ? s.owner
            : fallbackOwner;
        const preds = Array.isArray(s.predecessors)
          ? s.predecessors
              .filter((p): p is string => typeof p === "string")
              .map((p) => idMap.get(p) ?? p)
          : [];
        return {
          ...s,
          id: idMap.get(oldId) ?? `step-${randomUUID().slice(0, 8)}`,
          owner,
          predecessors: preds,
        };
      });
    }
    const parsed = providerPlanSchema.safeParse(json);
    if (!parsed.success) return null;
    return parsed.data;
  } catch {
    return null;
  }
}
