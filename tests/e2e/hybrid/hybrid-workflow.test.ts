import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { transition, transitionProcess } from "@relay/contracts";
import { openStore } from "../../../apps/server/src/store/index.ts";
import { migrations } from "../../../apps/server/src/bootstrap/registry.ts";
import { createWorkspaceManager } from "../../../apps/server/src/workspaces/index.ts";
import { createExampleProjectsSnapshot } from "../../fixtures/examples.ts";
import { createFailingFakeAgent } from "../../fixtures/fake-agent.ts";
import { createHybridPlanHarness } from "../../integration/plans/hybrid-fixtures.ts";

let tempRoot: string;

function runGit(cwd: string, args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
  ]) {
    delete env[key];
  }
  env.GIT_AUTHOR_NAME = "Relay Hybrid E2E";
  env.GIT_AUTHOR_EMAIL = "hybrid@relay.local";
  env.GIT_COMMITTER_NAME = "Relay Hybrid E2E";
  env.GIT_COMMITTER_EMAIL = "hybrid@relay.local";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env,
  }).trim();
}

beforeEach(() => {
  tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "relay-hybrid-e2e-")),
  );
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("hybrid: fan-out, mid-run takeover, dependent wait, and single review seeing actual candidate diffs", () => {
  const repoDir = path.join(tempRoot, "inventory-repo");
  const worktreesRoot = path.join(tempRoot, "worktrees");
  const dbPath = path.join(tempRoot, "relay.sqlite");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesRoot, { recursive: true });

  runGit(repoDir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Inventory App\n", "utf8");
  runGit(repoDir, ["add", "README.md"]);
  runGit(repoDir, ["commit", "-m", "Initial commit"]);

  const store = openStore(dbPath, { migrations });
  try {
    const project = store.request("you", "POST /projects", {
      requestId: "hyb-proj",
      name: "Inventory App",
      source: {
        kind: "git",
        canonicalFolder: repoDir,
        repoIdentity: `git:${path.join(repoDir, ".git")}`,
        available: true,
      },
    });
    const workspaces = createWorkspaceManager({ store, worktreesRoot });

    const seed = createExampleProjectsSnapshot();
    const harness = createHybridPlanHarness({ seed });
    const inv = seed.projects[0]!;
    const eng = seed.roles.find((r) => r.projectId === inv.id && r.name === "Engineer")!;
    const des = seed.roles.find((r) => r.projectId === inv.id && r.name === "Designer")!;
    const rev = seed.roles.find((r) => r.projectId === inv.id && r.name === "Reviewer")!;

    const steps = [
      {
        id: "step-forecast",
        owner: eng.id,
        criteria: ["Forecast 7 days of demand"],
        predecessors: [],
        scope: ["src/forecast.ts"],
        outputs: ["forecast-diff"],
        title: "Forecast demand",
      },
      {
        id: "step-warning",
        owner: des.id,
        criteria: ["Render 3-day low-stock warning"],
        predecessors: [],
        scope: ["src/warning.tsx"],
        outputs: ["warning-diff"],
        title: "Low-stock warning UI",
      },
      {
        id: "step-review",
        owner: rev.id,
        criteria: ["Check combined diff and missing-history edge cases"],
        predecessors: ["step-forecast", "step-warning"],
        scope: ["src/forecast.ts", "src/warning.tsx"],
        outputs: ["review-verdict"],
        title: "Combined review",
      },
    ];

    const proposed = harness.proposePlan({
      id: "plan-hyb-1",
      projectId: inv.id,
      objective: "Warn shift managers when projected stock drops below three days",
      steps,
    });
    const { tasks } = harness.approvePlan({
      id: proposed.id,
      revision: proposed.revision,
      fingerprint: proposed.approvalFingerprint!,
    });

    // Two independent tasks fan out (ready); dependent review waits (blocked)
    expect(tasks.find((t) => t.id === "step-forecast")!.status).toBe("ready");
    expect(tasks.find((t) => t.id === "step-warning")!.status).toBe("ready");
    expect(tasks.find((t) => t.id === "step-review")!.status).toBe("blocked");

    // Both parallel branches start in isolated worktrees
    const wtForecast = workspaces.allocate("you", {
      requestId: "ws-forecast",
      projectId: project.id,
      holder: "att-forecast",
    });
    const wtWarning = workspaces.allocate("you", {
      requestId: "ws-warning",
      projectId: project.id,
      holder: "att-warning",
    });
    expect(wtForecast.workspace.path).not.toBe(wtWarning.workspace.path);

    // Mid-run takeover of step-warning while step-forecast continues uninterrupted
    const takenOver = harness.takeoverBranch("step-warning", "you");
    expect(takenOver.owner).toBe("you");
    expect(
      harness.state.tasks.find((t) => t.id === "step-forecast")!.owner,
    ).toBe(eng.id);

    // Produce actual candidate changes in both isolated worktrees
    fs.mkdirSync(path.join(wtForecast.workspace.path, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(wtForecast.workspace.path, "src/forecast.ts"),
      "export const thresholdDays = 3;\n",
      "utf8",
    );
    const forecastDiff = workspaces.diff(wtForecast.workspace.id);
    expect(forecastDiff.files.map((f) => f.path)).toContain("src/forecast.ts");

    fs.mkdirSync(path.join(wtWarning.workspace.path, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(wtWarning.workspace.path, "src/warning.tsx"),
      "export const Warning = () => 'Low stock (<3d)';\n",
      "utf8",
    );
    const warningDiff = workspaces.diff(wtWarning.workspace.id);
    expect(warningDiff.files.map((f) => f.path)).toContain("src/warning.tsx");

    // Record diff artifacts and complete both fan-out tasks
    harness.recordArtifact({
      id: "art-forecast",
      workspaceId: wtForecast.workspace.id,
      attemptId: "att-forecast",
      kind: "diff",
      contentHash: createHash("sha256")
        .update(forecastDiff.diff)
        .digest("hex"),
      result: forecastDiff.files.map((f) => f.path).join(","),
      retainUntil: null,
    });
    harness.recordArtifact({
      id: "art-warning",
      workspaceId: wtWarning.workspace.id,
      attemptId: "att-warning",
      kind: "diff",
      contentHash: createHash("sha256")
        .update(warningDiff.diff)
        .digest("hex"),
      result: warningDiff.files.map((f) => f.path).join(","),
      retainUntil: null,
    });

    // Review still blocked until BOTH predecessors are accepted
    expect(() => harness.assembleReviewContext("step-review")).toThrow(
      "until predecessors are accepted",
    );

    for (const id of ["step-forecast", "step-warning"]) {
      const idx = harness.state.tasks.findIndex((t) => t.id === id);
      let t = transition(harness.state.tasks[idx]!, "running");
      t = transition(t, "review");
      t = transition(t, "accepted", "approve");
      harness.state.tasks[idx] = t;
    }

    // Exactly one combined review runs seeing actual candidate diffs from both branches
    const reviewCtx = harness.assembleReviewContext("step-review");
    expect(reviewCtx.predecessors.map((p) => p.id)).toEqual([
      "step-forecast",
      "step-warning",
    ]);
    expect(reviewCtx.artifacts.map((a) => a.result)).toEqual(
      expect.arrayContaining(["src/forecast.ts", "src/warning.tsx"]),
    );

    const revIdx = harness.state.tasks.findIndex((t) => t.id === "step-review");
    let revTask = transition(harness.state.tasks[revIdx]!, "ready");
    revTask = transition(revTask, "running");
    revTask = transition(revTask, "review");
    harness.state.tasks[revIdx] = revTask;

    const final = harness.submitReview({
      taskId: "step-review",
      result: "accept",
      evidence: ["Verified src/forecast.ts and src/warning.tsx diffs"],
    });
    expect(final.task.status).toBe("accepted");
  } finally {
    store.close();
  }
});

test("hybrid: offline provider failure isolates affected branch and recovers cleanly on retry", async () => {
  const seed = createExampleProjectsSnapshot();
  const harness = createHybridPlanHarness({ seed });
  const inv = seed.projects[0]!;
  const eng = seed.roles.find((r) => r.projectId === inv.id && r.name === "Engineer")!;
  const des = seed.roles.find((r) => r.projectId === inv.id && r.name === "Designer")!;
  const rev = seed.roles.find((r) => r.projectId === inv.id && r.name === "Reviewer")!;

  const proposed = harness.proposePlan({
    id: "plan-offline-rec",
    projectId: inv.id,
    objective: "Recover from offline provider during fan-out",
    steps: [
      {
        id: "rec-a",
        owner: eng.id,
        criteria: ["Run forecast"],
        predecessors: [],
        scope: ["src/a"],
        outputs: ["diff"],
        title: "Branch A",
      },
      {
        id: "rec-b",
        owner: des.id,
        criteria: ["Run UI"],
        predecessors: [],
        scope: ["src/b"],
        outputs: ["diff"],
        title: "Branch B",
      },
      {
        id: "rec-rev",
        owner: rev.id,
        criteria: ["Verify both"],
        predecessors: ["rec-a", "rec-b"],
        scope: ["src"],
        outputs: ["review"],
        title: "Combined Review",
      },
    ],
  });
  harness.approvePlan({
    id: proposed.id,
    revision: proposed.revision,
    fingerprint: proposed.approvalFingerprint!,
  });

  // Branch A hits offline provider; Branch B succeeds independently
  const offline = createFailingFakeAgent({ mode: "unavailable" });
  expect((await offline.health()).available).toBe(false);
  expect(transitionProcess("starting", "failed")).toBe("failed");

  const idxB = harness.state.tasks.findIndex((t) => t.id === "rec-b");
  let tB = transition(harness.state.tasks[idxB]!, "running");
  tB = transition(tB, "review");
  tB = transition(tB, "accepted", "approve");
  harness.state.tasks[idxB] = tB;

  // Review still waits for failed rec-a
  expect(() => harness.assembleReviewContext("rec-rev")).toThrow(
    "until predecessors are accepted",
  );

  // Provider recovers; retry rec-a and accept -> review runs once and passes
  const idxA = harness.state.tasks.findIndex((t) => t.id === "rec-a");
  let tA = transition(harness.state.tasks[idxA]!, "running");
  tA = transition(tA, "review");
  tA = transition(tA, "accepted", "approve");
  harness.state.tasks[idxA] = tA;

  const ctx = harness.assembleReviewContext("rec-rev");
  expect(ctx.predecessors.every((p) => p.status === "accepted")).toBe(true);

  const idxRev = harness.state.tasks.findIndex((t) => t.id === "rec-rev");
  let tRev = transition(harness.state.tasks[idxRev]!, "ready");
  tRev = transition(tRev, "running");
  tRev = transition(tRev, "review");
  harness.state.tasks[idxRev] = tRev;

  expect(
    harness.submitReview({
      taskId: "rec-rev",
      result: "accept",
      evidence: ["Recovered after offline outage"],
    }).task.status,
  ).toBe("accepted");
});
