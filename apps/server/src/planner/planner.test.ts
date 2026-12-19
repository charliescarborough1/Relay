import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migrations } from "../bootstrap/registry.ts";
import { StoreError } from "../store/errors.ts";
import { openStore, type Store } from "../store/index.ts";
import { createRunService } from "../runs/index.ts";
import { createWorkspaceManager } from "../workspaces/index.ts";
import { createReviewService } from "../review/index.ts";
import {
  computePlanFingerprint,
  createPlannerService,
} from "./index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      LANG: "C",
      GIT_AUTHOR_NAME: "Relay R18 Test",
      GIT_AUTHOR_EMAIL: "relay-r18@example.invalid",
      GIT_COMMITTER_NAME: "Relay R18 Test",
      GIT_COMMITTER_EMAIL: "relay-r18@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "stock.ts"), "export const days = 5;\n");
  git(dir, ["add", "stock.ts"]);
  git(dir, ["commit", "-m", "init"]);
  return fs.realpathSync(
    path.resolve(dir, git(dir, ["rev-parse", "--git-common-dir"])),
  );
}

function seedProjectAndRoles(store: Store, repoDir: string, commonDir: string) {
  const proj = store.request("user", "POST /projects", {
    requestId: `p-${Math.random().toString(36).slice(2)}`,
    name: "Inventory App",
    source: {
      kind: "git",
      canonicalFolder: repoDir,
      repoIdentity: commonDir,
      available: true,
    },
  });
  const isolated = store.request("user", "PATCH /projects/{id}", {
    requestId: `pt-${Math.random().toString(36).slice(2)}`,
    id: proj.id,
    revision: proj.revision,
    changes: { trust: "isolated" },
  });
  const mkRole = (name: string) =>
    store.request("user", "POST /projects/{id}/roles", {
      requestId: `r-${name}-${Math.random().toString(36).slice(2)}`,
      id: isolated.id,
      role: {
        name,
        provider: "fake",
        model: "fake-1",
        instructions: `${name} instructions`,
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: true,
          usage: true,
          interactive: false,
        },
        policy: ["isolated-worktree"],
        limits: { seconds: 120, turns: 10 },
        execution: "managed",
      },
    });
  return {
    project: isolated,
    engineer: mkRole("Engineer"),
    designer: mkRole("Designer"),
    reviewer: mkRole("Reviewer"),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("R-18 bounded lead delegation and review", () => {
  it("validates step caps, role targets, cycles, approval fingerprints, and rejects post-approval edits", () => {
    const root = makeTempDir("relay-r18-plan-");
    const repoDir = path.join(root, "repo");
    const commonDir = initRepo(repoDir);

    const store = openStore(":memory:", { migrations });
    const { project, engineer, designer, reviewer } = seedProjectAndRoles(
      store,
      repoDir,
      commonDir,
    );
    const planner = createPlannerService({ store, maxStepsPerPlan: 6 });

    // Rejects cyclic dependency
    expect(() =>
      planner.proposePlan("user", {
        requestId: "cyc-1",
        id: project.id,
        objective: "Cyclic plan",
        steps: [
          {
            id: "a",
            owner: engineer.id,
            criteria: ["A"],
            predecessors: ["b"],
            scope: ["stock.ts"],
            outputs: ["diff"],
            title: "Step A",
          },
          {
            id: "b",
            owner: designer.id,
            criteria: ["B"],
            predecessors: ["a"],
            scope: ["stock.ts"],
            outputs: ["diff"],
            title: "Step B",
          },
        ],
      }),
    ).toThrow(StoreError);

    // Rejects unknown role target
    expect(() =>
      planner.proposePlan("user", {
        requestId: "bad-role-1",
        id: project.id,
        objective: "Bad role",
        steps: [
          {
            id: "s1",
            owner: "nonexistent-role",
            criteria: ["Done"],
            predecessors: [],
            scope: ["stock.ts"],
            outputs: ["diff"],
            title: "Step 1",
          },
        ],
      }),
    ).toThrow(/Unknown role target/i);

    // Propose valid 2-parallel + 1-review plan
    const steps = [
      {
        id: "forecast",
        owner: engineer.id,
        criteria: ["Compute 3-day threshold"],
        predecessors: [],
        scope: ["stock.ts"],
        outputs: ["diff"],
        title: "Implement forecast",
      },
      {
        id: "banner",
        owner: designer.id,
        criteria: ["Render warning banner"],
        predecessors: [],
        scope: ["ui.ts"],
        outputs: ["diff"],
        title: "Build warning UI",
      },
      {
        id: "combined-review",
        owner: reviewer.id,
        criteria: ["Verify combined diff"],
        predecessors: ["forecast", "banner"],
        scope: ["stock.ts", "ui.ts"],
        outputs: ["review"],
        title: "Combined review",
      },
    ];
    const proposed = planner.proposePlan("user", {
      requestId: "prop-1",
      id: project.id,
      objective: "Warn shift managers below 3 days",
      steps,
    });
    const staleFingerprint = computePlanFingerprint(
      proposed.objective,
      proposed.steps,
    );

    // User edits plan before approving -> old fingerprint MUST be rejected!
    const edited = planner.updatePlan("user", {
      requestId: "edit-1",
      id: proposed.id,
      revision: proposed.revision,
      objective: "Warn shift managers below 3 days (revised)",
      steps,
    });
    expect(() =>
      planner.approvePlan("user", {
        requestId: "approve-stale",
        id: edited.id,
        revision: edited.revision,
        fingerprint: staleFingerprint,
      }),
    ).toThrow(/fingerprint/i);

    // Approving with exact fingerprint materializes tasks atomically!
    const freshFingerprint = computePlanFingerprint(
      edited.objective,
      edited.steps,
    );
    const approved = planner.approvePlan("user", {
      requestId: "approve-ok",
      id: edited.id,
      revision: edited.revision,
      fingerprint: freshFingerprint,
    });
    expect(approved.status).toBe("approved");
    expect(approved.approvalFingerprint).toBe(freshFingerprint);

    const tasks = store.snapshot().tasks;
    expect(tasks.find((t) => t.id === "forecast")?.status).toBe("ready");
    expect(tasks.find((t) => t.id === "banner")?.status).toBe("ready");
    expect(tasks.find((t) => t.id === "combined-review")?.status).toBe("blocked");

    // Editing after approval is rejected!
    expect(() =>
      planner.updatePlan("user", {
        requestId: "edit-after-approve",
        id: approved.id,
        revision: approved.revision,
        objective: "Sneaky edit",
        steps,
      }),
    ).toThrow(/after it is approved/i);

    // Direct work outside a plan works independently even when plan is paused!
    planner.pausePlan("user", {
      requestId: "pause-1",
      id: approved.id,
      revision: approved.revision,
    });
    const directTask = store.request("user", "POST /projects/{id}/tasks", {
      requestId: "direct-1",
      id: project.id,
      task: {
        id: "direct-fix",
        owner: engineer.id,
        criteria: ["Fix typo"],
        predecessors: [],
        scope: ["README.md"],
        outputs: ["diff"],
        title: "Direct typo fix",
      },
      execution: "managed",
      status: "ready",
    });
    expect(directTask.planId).toBeNull();

    store.close();
  });

  it("gates review until all prerequisites are accepted, passes candidate artifacts, and escalates after bounded rework limit", () => {
    const root = makeTempDir("relay-r18-review-");
    const repoDir = path.join(root, "repo");
    const worktreesRoot = path.join(root, "wt");
    const commonDir = initRepo(repoDir);

    const store = openStore(":memory:", { migrations });
    const { project, engineer, reviewer } = seedProjectAndRoles(
      store,
      repoDir,
      commonDir,
    );
    const workspaces = createWorkspaceManager({ store, worktreesRoot });
    const runs = createRunService({ store, workspaces });
    const planner = createPlannerService({ store });
    const review = createReviewService({ store, workspaces, maxRevisions: 1 });

    const proposed = planner.proposePlan("user", {
      requestId: "rev-plan",
      id: project.id,
      objective: "Feature + review",
      steps: [
        {
          id: "impl",
          owner: engineer.id,
          criteria: ["Write change"],
          predecessors: [],
          scope: ["stock.ts"],
          outputs: ["diff"],
          title: "Implement feature",
        },
        {
          id: "rev",
          owner: reviewer.id,
          criteria: ["Inspect diff"],
          predecessors: ["impl"],
          scope: ["stock.ts"],
          outputs: ["review"],
          title: "Review feature",
        },
      ],
    });
    planner.approvePlan("user", {
      requestId: "rev-approve",
      id: proposed.id,
      revision: proposed.revision,
      fingerprint: computePlanFingerprint(proposed.objective, proposed.steps),
    });

    // Review cannot start before prerequisite 'impl' is accepted!
    expect(() => review.assembleReviewContext("rev")).toThrow(
      /prerequisites must be accepted/i,
    );

    // Run impl, produce an artifact, move impl to review, test bounded rejection -> rework -> escalation!
    const implTask = store.snapshot().tasks.find((t) => t.id === "impl")!;
    const run = runs.startRun("user", {
      requestId: "impl-run",
      id: implTask.id,
      revision: implTask.revision,
      execution: "managed",
    });
    const ws = workspaces.allocate("user", {
      requestId: "impl-ws",
      projectId: project.id,
      holder: run.attemptIds[0]!,
    });
    const art = runs.recordArtifact("user", {
      requestId: "impl-art",
      workspaceId: ws.workspace.id,
      attemptId: run.attemptIds[0]!,
      kind: "diff",
      result: "--- a/stock.ts\n+++ b/stock.ts\n-days = 5\n+days = 3\n",
    });

    // Move impl to review
    const impl2 = store.request("user", "PATCH /tasks/{id}", {
      requestId: "impl-running",
      id: implTask.id,
      revision: store.snapshot().tasks.find((t) => t.id === "impl")!.revision,
      changes: { status: "running" },
    });
    const implInReview = store.request("user", "PATCH /tasks/{id}", {
      requestId: "impl-review",
      id: impl2.id,
      revision: impl2.revision,
      changes: { status: "review" },
    });

    // Rejection #1 (within maxRevisions = 1) -> returns to ready for bounded rework!
    const rej1 = review.submitReview("user", {
      requestId: "rej-1",
      id: implInReview.id,
      revision: implInReview.revision,
      result: "changes",
      evidence: ["Handle exact 3-day threshold"],
    });
    expect(rej1.escalatedToInbox).toBe(false);
    expect(rej1.revisionCount).toBe(1);
    expect(rej1.task.status).toBe("ready");

    // Rework back to review, then Rejection #2 (exceeds maxRevisions = 1) -> stops & routes to Inbox!
    const implReRunning = store.request("user", "PATCH /tasks/{id}", {
      requestId: "impl-rerun",
      id: rej1.task.id,
      revision: rej1.task.revision,
      changes: { status: "running" },
    });
    const implReReview = store.request("user", "PATCH /tasks/{id}", {
      requestId: "impl-rereview",
      id: implReRunning.id,
      revision: implReRunning.revision,
      changes: { status: "review" },
    });
    const rej2 = review.submitReview("user", {
      requestId: "rej-2",
      id: implReReview.id,
      revision: implReReview.revision,
      result: "changes",
      evidence: ["Still failing edge case"],
    });
    expect(rej2.escalatedToInbox).toBe(true);
    expect(rej2.revisionCount).toBe(2);
    expect(rej2.task.status).toBe("blocked");
    expect(rej2.decision).toBeDefined();

    // Now unblock & accept impl -> 'rev' automatically unblocks to ready and sees actual candidate artifact!
    const implReady = store.request("user", "PATCH /tasks/{id}", {
      requestId: "impl-unblock",
      id: rej2.task.id,
      revision: rej2.task.revision,
      changes: { status: "ready" },
    });
    const implRun3 = store.request("user", "PATCH /tasks/{id}", {
      requestId: "impl-run3",
      id: implReady.id,
      revision: implReady.revision,
      changes: { status: "running" },
    });
    const implRev3 = store.request("user", "PATCH /tasks/{id}", {
      requestId: "impl-rev3",
      id: implRun3.id,
      revision: implRun3.revision,
      changes: { status: "review" },
    });
    review.submitReview("user", {
      requestId: "accept-impl",
      id: implRev3.id,
      revision: implRev3.revision,
      result: "accept",
      evidence: [art.contentHash],
    });

    const revTask = store.snapshot().tasks.find((t) => t.id === "rev")!;
    expect(revTask.status).toBe("ready");
    const ctx = review.assembleReviewContext("rev");
    expect(ctx.artifacts.map((a) => a.id)).toContain(art.id);

    store.close();
  });

  it("lets chosen lead push a build plan, advises parallel vs single-agent efficiency, supports comments and retry with provider + fallback", async () => {
    const dir = makeTempDir("relay-lead-plan-");
    const repo = path.join(dir, "repo");
    const commonDir = initRepo(repo);
    const store = openStore(":memory:", { migrations });
    const { project, engineer: roleA, designer: roleB, reviewer: roleC } =
      seedProjectAndRoles(store, repo, commonDir);

    // Explicitly choose roleA as the project's lead agent.
    const withLead = store.request("user", "PATCH /projects/{id}", {
      requestId: "set-lead",
      id: project.id,
      revision: project.revision,
      changes: { leadRoleId: roleA.id },
    });
    expect(withLead.leadRoleId).toBe(roleA.id);

    // 1. Test fallback workload-aware generation when multiple agents exist.
    const fallbackPlanner = createPlannerService({ store });
    const generated = await fallbackPlanner.generatePlan("user", {
      requestId: "gen-1",
      id: project.id,
      objective: "Build notifications API and dashboard UI with integration tests",
      delegationMode: "auto",
    });
    expect(generated.status).toBe("proposed");
    expect(generated.leadRoleId).toBe(roleA.id);
    expect(generated.generationSource).toBe("fallback");
    expect(generated.delegationMode).toBe("parallel");
    expect(generated.recommendation).toBeDefined();
    expect(generated.recommendation!.mode).toBe("parallel");
    expect(generated.recommendation!.activeAgentCount).toBe(3);
    expect(generated.recommendation!.parallelStepCount).toBeGreaterThanOrEqual(2);
    expect(generated.recommendation!.estimatedSpeedup).toBeGreaterThan(1);
    expect(generated.recommendation!.estimatedParallelTokens).toBeGreaterThan(
      generated.recommendation!.estimatedSingleTokens,
    );

    // 2. Leave a comment on the proposed build plan.
    const commented = fallbackPlanner.addComment("user", {
      requestId: "cmt-1",
      id: generated.id,
      revision: generated.revision,
      body: "Keep this token-efficient and run sequentially with a single agent.",
    });
    expect(commented.comments?.length).toBe(1);
    expect(commented.comments![0]!.body).toContain("token-efficient");

    // 3. Retry with lead (switches to single-agent mode and records revision note).
    const retried = await fallbackPlanner.retryPlan("user", {
      requestId: "retry-1",
      id: commented.id,
      revision: commented.revision,
      delegationMode: "single",
      feedback: "Consolidate onto the lead agent to save tokens.",
    });
    expect(retried.delegationMode).toBe("single");
    expect(retried.steps.every((s) => s.owner === roleA.id)).toBe(true);
    expect(retried.recommendation!.mode).toBe("single");
    expect(retried.comments!.some((c) => c.kind === "retry")).toBe(true);
    expect(retried.comments!.some((c) => c.kind === "revision")).toBe(true);

    // 4. Test provider-backed lead generation when generateWithProvider returns valid JSON.
    const providerPlanner = createPlannerService({
      store,
      async generateWithProvider({ leadRole }) {
        expect(leadRole.id).toBe(roleB.id);
        return JSON.stringify({
          objective: "Add dark mode toggle and theme persistence",
          delegationMode: "parallel",
          steps: [
            {
              id: "s1",
              title: "Implement theme persistence API",
              owner: roleA.id,
              criteria: ["Settings endpoint saves theme"],
              predecessors: [],
              scope: ["api"],
              outputs: ["diff"],
            },
            {
              id: "s2",
              title: "Build dark mode toggle UI",
              owner: roleB.id,
              criteria: ["Toggle switches theme immediately"],
              predecessors: [],
              scope: ["ui"],
              outputs: ["diff"],
            },
            {
              id: "s3",
              title: "Verify theme persistence end-to-end",
              owner: roleC.id,
              criteria: ["Reload keeps chosen theme"],
              predecessors: ["s1", "s2"],
              scope: ["review"],
              outputs: ["review-verdict"],
            },
          ],
        });
      },
    });

    const fromProvider = await providerPlanner.generatePlan("user", {
      requestId: "gen-provider",
      id: project.id,
      leadRoleId: roleB.id,
      objective: "Add dark mode toggle and theme persistence",
      delegationMode: "parallel",
    });
    expect(fromProvider.generationSource).toBe("provider");
    expect(fromProvider.leadRoleId).toBe(roleB.id);
    expect(fromProvider.steps.length).toBe(3);
    expect(fromProvider.recommendation!.mode).toBe("parallel");

    // 5. Rejecting the first plan cancels it cleanly.
    const rejected = fallbackPlanner.rejectPlan("user", {
      requestId: "rej-plan",
      id: retried.id,
      revision: retried.revision,
    });
    expect(rejected.status).toBe("cancelled");

    store.close();
  });
});
