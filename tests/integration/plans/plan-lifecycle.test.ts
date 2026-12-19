import { expect, test } from "vitest";
import { role, transition } from "@relay/contracts";
import { createExampleProjectsSnapshot } from "../../fixtures/examples.ts";
import {
  computePlanFingerprint,
  createHybridPlanHarness,
} from "./hybrid-fixtures.ts";

test("plans: editing a plan invalidates old approval fingerprint; enforces step cap and acyclicity", () => {
  const harness = createHybridPlanHarness({ maxStepsPerPlan: 6 });
  const project = harness.state.projects[0]!;
  const engineer = harness.state.roles.find(
    (r) => r.projectId === project.id && r.name === "Engineer",
  )!;

  const steps1 = [
    {
      id: "step-1",
      owner: engineer.id,
      criteria: ["Implement core logic"],
      predecessors: [],
      scope: ["src/core"],
      outputs: ["diff"],
      title: "Implement core logic",
    },
  ];
  const proposed = harness.proposePlan({
    id: "plan-edit-test",
    projectId: project.id,
    objective: "Initial objective",
    steps: steps1,
  });
  const oldFingerprint = proposed.approvalFingerprint!;

  const edited = harness.updatePlan({
    id: proposed.id,
    revision: proposed.revision,
    objective: "Revised objective",
    steps: steps1,
  });
  expect(edited.approvalFingerprint).not.toBe(oldFingerprint);

  // Old fingerprint is rejected
  expect(() =>
    harness.approvePlan({
      id: edited.id,
      revision: edited.revision,
      fingerprint: oldFingerprint,
    }),
  ).toThrow("fingerprint does not match");

  // Updated fingerprint materializes tasks
  const approved = harness.approvePlan({
    id: edited.id,
    revision: edited.revision,
    fingerprint: edited.approvalFingerprint!,
  });
  expect(approved.tasks).toHaveLength(1);
  expect(approved.tasks[0]!.planId).toBe(edited.id);

  // Direct tasks outside a plan remain independent
  expect(
    harness.state.tasks.some((t) => t.planId === null && t.projectId === project.id),
  ).toBe(true);

  // >6 steps rejected
  const sevenSteps = Array.from({ length: 7 }, (_, i) => ({
    id: `s-${i}`,
    owner: engineer.id,
    criteria: ["Done"],
    predecessors: [],
    scope: ["src"],
    outputs: ["diff"],
    title: `Step ${i}`,
  }));
  expect(() =>
    harness.proposePlan({
      id: "plan-too-big",
      projectId: project.id,
      objective: "Too many steps",
      steps: sevenSteps,
    }),
  ).toThrow("maxStepsPerPlan");

  // Cyclic DAG rejected
  expect(() =>
    harness.proposePlan({
      id: "plan-cycle",
      projectId: project.id,
      objective: "Cyclic",
      steps: [
        { ...steps1[0]!, id: "a", predecessors: ["b"] },
        { ...steps1[0]!, id: "b", predecessors: ["a"] },
      ],
    }),
  ).toThrow("cyclic");
});

test("plans: paused branches, failed dependencies, bounded rework limit, and mixed-provider capabilities", () => {
  const seed = createExampleProjectsSnapshot();
  const project = seed.projects[0]!;

  // Add mixed-provider roles: Codex (managed, steer), Claude Code (managed, approval), Ollama (local, no shell)
  const codexRole = role.parse({
    id: "role-codex",
    revision: 0,
    projectId: project.id,
    name: "Codex Engineer",
    provider: "codex",
    model: "gpt-5-codex",
    instructions: "Implement backend",
    capabilities: {
      approval: true,
      interrupt: true,
      resume: true,
      steer: true,
      usage: true,
      interactive: true,
    },
    policy: ["isolated"],
    limits: { seconds: 300, turns: 10 },
    execution: "managed",
  });
  const ollamaRole = role.parse({
    id: "role-ollama",
    revision: 0,
    projectId: project.id,
    name: "Local Reviewer",
    provider: "ollama",
    model: "qwen2.5-coder",
    instructions: "Review supplied evidence offline",
    capabilities: {
      approval: false,
      interrupt: true,
      resume: false,
      steer: false,
      usage: true,
      interactive: false,
    },
    policy: ["read"],
    limits: { seconds: 120, turns: 1 },
    execution: "local",
  });
  seed.roles.push(codexRole, ollamaRole);

  const harness = createHybridPlanHarness({ seed, maxRevisions: 1 });
  const steps = [
    {
      id: "h-a",
      owner: codexRole.id,
      criteria: ["Build forecast"],
      predecessors: [],
      scope: ["src/forecast"],
      outputs: ["diff"],
      title: "Forecast",
    },
    {
      id: "h-b",
      owner: "inventory-app-designer",
      criteria: ["Build warning UI"],
      predecessors: [],
      scope: ["src/ui"],
      outputs: ["diff"],
      title: "Warning UI",
    },
    {
      id: "h-rev",
      owner: ollamaRole.id,
      criteria: ["Review combined changes"],
      predecessors: ["h-a", "h-b"],
      scope: ["src/forecast", "src/ui"],
      outputs: ["review"],
      title: "Combined Review",
    },
  ];
  const p = harness.proposePlan({
    id: "plan-mixed",
    projectId: project.id,
    objective: "Mixed-provider plan",
    steps,
  });
  harness.approvePlan({
    id: p.id,
    revision: p.revision,
    fingerprint: computePlanFingerprint(p.objective, steps),
  });

  // Pause branch h-b; h-a stays ready
  const pausedB = harness.pauseBranch("h-b");
  expect(pausedB.status).toBe("blocked");
  expect(harness.state.tasks.find((t) => t.id === "h-a")!.status).toBe("ready");

  // Failed/incomplete dependency blocks review assembly
  expect(() => harness.assembleReviewContext("h-rev")).toThrow(
    "until predecessors are accepted",
  );

  // Resume h-b and accept both predecessors
  harness.resumeBranch("h-b");
  for (const id of ["h-a", "h-b"]) {
    const idx = harness.state.tasks.findIndex((t) => t.id === id);
    let t = transition(harness.state.tasks[idx]!, "running");
    t = transition(t, "review");
    t = transition(t, "accepted", "approve");
    harness.state.tasks[idx] = t;
  }

  // Put h-rev into review and test bounded rework limit (maxRevisions = 1)
  const revIdx = harness.state.tasks.findIndex((t) => t.id === "h-rev");
  let revTask = transition(harness.state.tasks[revIdx]!, "ready");
  revTask = transition(revTask, "running");
  revTask = transition(revTask, "review");
  harness.state.tasks[revIdx] = revTask;

  const firstChanges = harness.submitReview({
    taskId: "h-rev",
    result: "changes",
    evidence: ["Missing edge case"],
  });
  expect(firstChanges.task.status).toBe("ready");

  // Re-enter review; second changes request hits cap and escalates to Inbox
  revTask = transition(harness.state.tasks[revIdx]!, "running");
  revTask = transition(revTask, "review");
  harness.state.tasks[revIdx] = revTask;

  const secondChanges = harness.submitReview({
    taskId: "h-rev",
    result: "changes",
    evidence: ["Still failing"],
  });
  expect(secondChanges.escalatedDecision).toBeDefined();
  expect(secondChanges.escalatedDecision?.response).toBeNull();
});
