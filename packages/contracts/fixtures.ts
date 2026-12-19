import { snapshot } from "./records.ts";
export function fixtures(count = 1) {
  if (!Number.isSafeInteger(count) || count < 0 || count > 10000)
    throw RangeError("Expected 0–10000 projects");
  const projects = Array.from({ length: count }, (_, i) => ({
    id: "p" + i,
    name: "Fixture " + (i + 1),
    revision: 0,
    source: {
      kind: "folder",
      canonicalFolder: "/synthetic/" + i,
      repoIdentity: null,
      available: false,
    },
    manualNote: "",
    evidence: [],
    lastMeaningfulEvent: null,
  }));
  const roles = projects.map((p) => ({
    id: "role-" + p.id,
    projectId: p.id,
    revision: 0,
    name: "Engineer",
    provider: "fake",
    model: "test",
    instructions: "",
    execution: "managed",
    policy: [],
    limits: { seconds: 60, turns: 1 },
    capabilities: {
      approval: false,
      interrupt: false,
      resume: false,
      steer: false,
      usage: false,
      interactive: false,
    },
  }));
  const tasks = roles.map((r) => ({
    id: "task-" + r.id,
    projectId: r.projectId,
    owner: r.id,
    revision: 0,
    title: "Inspect fixture",
    criteria: ["Return a summary"],
    outputs: ["summary"],
    scope: [],
    predecessors: [],
    execution: "managed",
    status: "ready",
    planId: null,
    currentAttemptId: null,
  }));
  return snapshot.parse({
    cursor: 0,
    projects,
    roles,
    tasks,
    plans: [],
    runs: [],
    attempts: [],
    decisions: [],
    workspaces: [],
    sessions: [],
    layouts: [],
    artifacts: [],
    messages: [],
  });
}
