import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RunPanel,
  canMarkTaskCompleted,
  deriveRunSummary,
  findTaskForDecision,
  getRunControlGates,
} from "./index.ts";
import { TerminalPane } from "../terminals/TerminalPane.tsx";
import {
  createWorkspaceFixtureClient,
  createWorkspaceFixtureSeed,
} from "../workspace/fixtureHarness.ts";

describe("ui: runs model, capability gating, and managed activity", () => {
  test("deriveRunSummary and findTaskForDecision resolve run, attempt, and linked task", () => {
    const seed = createWorkspaceFixtureSeed();
    const task = seed.tasks.find((t) => t.id === "task-inv-1")!;
    const summary = deriveRunSummary(
      task,
      seed.runs,
      seed.attempts,
      seed.decisions,
      seed.roles,
    );
    expect(summary.provider).toBe("codex");
    expect(summary.scope).toEqual(["forecast"]);
    expect(summary.pendingDecision?.id).toBe("dec-inv-1");
    expect(summary.usageLabel).toContain("1200 tokens");

    const linked = findTaskForDecision(
      seed.decisions[0]!,
      seed.attempts,
      seed.tasks,
    );
    expect(linked?.id).toBe("task-inv-1");
  });

  test("canMarkTaskCompleted blocks completion while review or decision is pending", () => {
    const seed = createWorkspaceFixtureSeed();
    const task = seed.tasks.find((t) => t.id === "task-inv-1")!;
    expect(
      canMarkTaskCompleted(task, seed.decisions, seed.attempts).allowed,
    ).toBe(false);

    const reviewTask = { ...task, status: "review" as const };
    const gate = canMarkTaskCompleted(reviewTask, [], seed.attempts);
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toContain("review is pending");
  });

  test("getRunControlGates disables unsupported provider capabilities with explanatory copy", () => {
    const seed = createWorkspaceFixtureSeed();
    const task = seed.tasks.find((t) => t.id === "task-inv-2")!;
    const role = seed.roles.find((r) => r.id === "role-inv-design")!;
    const run = {
      id: "run-2",
      revision: 0,
      taskId: task.id,
      execution: "managed" as const,
      state: "running" as const,
      attemptIds: ["att-2"],
      createdAt: "2026-12-14T00:00:00Z",
    };
    const attempt = {
      ...seed.attempts[0]!,
      id: "att-2",
      runId: "run-2",
      taskId: task.id,
      roleVersion: {
        ...role,
        versionId: "rv-2",
        capabilities: Object.freeze({
          approval: true,
          interrupt: true,
          resume: false,
          steer: false,
          usage: false,
          interactive: false,
        }),
        policy: Object.freeze(role.policy),
        limits: Object.freeze(role.limits),
      },
    };

    const gates = getRunControlGates(task, run, attempt, role, [
      {
        provider: "claude-code",
        available: true,
        capabilities: {
          approval: true,
          interrupt: true,
          resume: false,
          steer: false,
          usage: false,
          interactive: false,
        },
      },
    ]);

    expect(gates.interrupt.allowed).toBe(true);
    expect(gates.steer.allowed).toBe(false);
    expect(gates.steer.reason).toContain("does not support mid-turn steering");
  });

  test("managed activity pane renders without a shell prompt", () => {
    const seed = createWorkspaceFixtureSeed();
    const html = renderToStaticMarkup(
      <TerminalPane
        paneIndex={0}
        slot={{
          projectId: "proj-inventory",
          roleId: "role-inv-design",
          kind: "activity",
        }}
        projects={seed.projects}
        roles={seed.roles}
        tasks={seed.tasks}
        runs={seed.runs}
        attempts={seed.attempts}
        decisions={seed.decisions}
        messages={seed.messages}
        session={null}
        output=""
        draft=""
        focused={true}
        zoomed={false}
        busy={false}
        onFocus={() => {}}
        onSwapTarget={() => {}}
        onDraftChange={() => {}}
        onSendInput={() => {}}
        onToggleMaximize={() => {}}
      />,
    );
    expect(html).toContain("Managed activity");
    expect(html).not.toContain('class="relay-prompt"');
  });

  test("fixture client supports run start, actions, and artifacts", async () => {
    const client = createWorkspaceFixtureClient();
    const artifacts = await client.request("GET /runs/{id}/artifacts", {
      id: "run-inv-1",
    });
    expect(artifacts.some((a) => a.kind === "diff")).toBe(true);
    expect(artifacts.some((a) => a.kind === "evidence")).toBe(true);

    const cancelled = await client.request("POST /runs/{id}/actions", {
      requestId: "act-1",
      id: "run-inv-1",
      revision: 0,
      action: "cancel",
    });
    expect(cancelled.state).toBe("cancelled");
  });

  test("RunPanel renders run metadata and capability notes", () => {
    const seed = createWorkspaceFixtureSeed();
    const client = createWorkspaceFixtureClient(seed);
    const task = seed.tasks.find((t) => t.id === "task-inv-1")!;
    const html = renderToStaticMarkup(
      <RunPanel
        client={client}
        task={task}
        runs={seed.runs}
        attempts={seed.attempts}
        decisions={seed.decisions}
        roles={seed.roles}
        providers={[]}
        busy={false}
        onMutated={() => {}}
        onResolveDecision={() => {}}
      />,
    );
    expect(html).toContain("codex");
    expect(html).toContain("forecast");
    expect(html).toContain("1200 tokens");
  });
});
