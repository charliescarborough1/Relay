import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter, Event } from "@relay/contracts";
import { ordered } from "../bootstrap/migrations.ts";
import { coreMigration } from "../store/database.ts";
import { StoreError } from "../store/errors.ts";
import { openStore, type Store } from "../store/index.ts";
import { createWorkspaceManager } from "../workspaces/index.ts";
import { createRunService } from "../runs/index.ts";
import { createScheduler, queueMigration } from "./index.ts";

const tempDirs: string[] = [];
const allMigrations = ordered([coreMigration, queueMigration]);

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
      GIT_AUTHOR_NAME: "Relay R14 Test",
      GIT_AUTHOR_EMAIL: "relay-r14@example.invalid",
      GIT_COMMITTER_NAME: "Relay R14 Test",
      GIT_COMMITTER_EMAIL: "relay-r14@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  git(dir, ["add", "app.ts"]);
  git(dir, ["commit", "-m", "init"]);
  return fs.realpathSync(
    path.resolve(dir, git(dir, ["rev-parse", "--git-common-dir"])),
  );
}

function seedProjectAndRole(store: Store, repoDir: string, commonDir: string) {
  const proj = store.request("user", "POST /projects", {
    requestId: `p-${Math.random().toString(36).slice(2)}`,
    name: "Scheduler Test Repo",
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
  const role = store.request("user", "POST /projects/{id}/roles", {
    requestId: `r-${Math.random().toString(36).slice(2)}`,
    id: isolated.id,
    role: {
      name: "Engineer",
      provider: "fake",
      model: "fake-1",
      instructions: "Implement safely",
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
  return { project: isolated, role };
}

function createFakeAdapter(
  projectId: string,
  options: {
    events?: (attemptId: string, taskId: string) => Event[];
    failStream?: boolean;
    onStart?: (attemptId: string) => void;
  } = {},
): Adapter {
  return {
    async health() {
      return {
        provider: "fake",
        available: true,
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: true,
          usage: true,
          interactive: false,
        },
      };
    },
    async start(ctx) {
      options.onStart?.(ctx.id);
      return `fake-thread-${ctx.id}`;
    },
    async *events(ctx) {
      const list =
        options.events?.(ctx.id, ctx.taskId) ?? [
          {
            v: 1,
            seq: 1,
            type: "attempt.changed",
            projectId,
            taskId: ctx.taskId,
            attemptId: ctx.id,
            at: "2026-12-14T06:30:00.000Z",
            data: { summary: "Fake engineer produced summary" },
          },
        ];
      for (const item of list) {
        yield item;
      }
      if (options.failStream) {
        throw new Error("Simulated provider connection drop");
      }
    },
    async respond() {},
    async interrupt() {},
    async resume(ctx) {
      return ctx.providerHandle ?? `fake-thread-${ctx.id}`;
    },
    async steer() {},
    async usage() {
      return { tokens: 120, cost: 0 };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("R-14 job scheduler and recovery loop", () => {
  it("prevents duplicate claims, enforces concurrency limits, and moves finished work to review (never accepted)", async () => {
    const root = makeTempDir("relay-r14-claim-");
    const repoDir = path.join(root, "repo");
    const worktreesRoot = path.join(root, "wt");
    const commonDir = initRepo(repoDir);

    const store = openStore(":memory:", { migrations: allMigrations });
    const { project, role } = seedProjectAndRole(store, repoDir, commonDir);
    const workspaces = createWorkspaceManager({ store, worktreesRoot });
    const providers = new Map<string, Adapter>([
      ["fake", createFakeAdapter(project.id)],
    ]);
    const runs = createRunService({ store, workspaces, providers });
    const scheduler = createScheduler({
      store,
      runs,
      workspaces,
      providers,
      maxConcurrentRuns: 1,
    });

    const t1 = store.request("user", "POST /projects/{id}/tasks", {
      requestId: "t1",
      id: project.id,
      task: {
        id: "task-1",
        owner: role.id,
        criteria: ["Ship task 1"],
        predecessors: [],
        scope: ["app.ts"],
        outputs: ["diff"],
        title: "Task 1",
      },
      execution: "managed",
      status: "ready",
    });
    const t2 = store.request("user", "POST /projects/{id}/tasks", {
      requestId: "t2",
      id: project.id,
      task: {
        id: "task-2",
        owner: role.id,
        criteria: ["Ship task 2"],
        predecessors: [],
        scope: ["app.ts"],
        outputs: ["diff"],
        title: "Task 2",
      },
      execution: "managed",
      status: "ready",
    });

    runs.startRun("user", {
      requestId: "run-1",
      id: t1.id,
      revision: t1.revision,
      execution: "managed",
    });
    runs.startRun("user", {
      requestId: "run-2",
      id: t2.id,
      revision: t2.revision,
      execution: "managed",
    });

    // Worker A claims task-1; concurrency limit 1 blocks Worker B from claiming task-1 or task-2!
    const claimA = scheduler.claimNext("worker-a");
    expect(claimA).not.toBeNull();
    expect(claimA!.task.id).toBe("task-1");
    expect(claimA!.attempt.workspaceId).toBeTruthy();

    const claimB = scheduler.claimNext("worker-b");
    expect(claimB).toBeNull();

    // Execute claimA to completion -> task-1 moves to review (NEVER accepted!).
    const finished = await scheduler.executeClaimed(claimA!);
    expect(finished.state).toBe("succeeded");
    expect(finished.usage.tokens).toBe(120);
    const updatedTask1 = store
      .snapshot()
      .tasks.find((t) => t.id === "task-1")!;
    expect(updatedTask1.status).toBe("review");

    // Slot is now free -> Worker B claims task-2!
    const claimB2 = scheduler.claimNext("worker-b");
    expect(claimB2).not.toBeNull();
    expect(claimB2!.task.id).toBe("task-2");

    store.close();
  });

  it("recovers restarts between claim and launch, and requires explicit reconciliation for unknown outcomes", async () => {
    const root = makeTempDir("relay-r14-recover-");
    const dbPath = path.join(root, "relay.sqlite");
    const repoDir = path.join(root, "repo");
    const worktreesRoot = path.join(root, "wt");
    const commonDir = initRepo(repoDir);

    let clock = Date.parse("2026-12-14T06:30:00.000Z");
    const store1 = openStore(dbPath, {
      migrations: allMigrations,
      now: () => clock,
    });
    const { project, role } = seedProjectAndRole(store1, repoDir, commonDir);
    const workspaces1 = createWorkspaceManager({
      store: store1,
      worktreesRoot,
      now: () => clock,
    });
    const providers1 = new Map<string, Adapter>([
      ["fake", createFakeAdapter(project.id)],
    ]);
    const runs1 = createRunService({
      store: store1,
      workspaces: workspaces1,
      providers: providers1,
      now: () => clock,
    });
    const scheduler1 = createScheduler({
      store: store1,
      runs: runs1,
      workspaces: workspaces1,
      providers: providers1,
      now: () => clock,
    });

    const t1 = store1.request("user", "POST /projects/{id}/tasks", {
      requestId: "rec-t1",
      id: project.id,
      task: {
        id: "task-before-launch",
        owner: role.id,
        criteria: ["Recoverable before launch"],
        predecessors: [],
        scope: ["app.ts"],
        outputs: ["diff"],
        title: "Before launch",
      },
      execution: "managed",
      status: "ready",
    });
    const t2 = store1.request("user", "POST /projects/{id}/tasks", {
      requestId: "rec-t2",
      id: project.id,
      task: {
        id: "task-mid-run",
        owner: role.id,
        criteria: ["Unknown outcome needs reconcile"],
        predecessors: [],
        scope: ["app.ts"],
        outputs: ["diff"],
        title: "Mid run",
      },
      execution: "managed",
      status: "ready",
    });

    runs1.startRun("user", {
      requestId: "rec-r1",
      id: t1.id,
      revision: t1.revision,
      execution: "managed",
    });
    runs1.startRun("user", {
      requestId: "rec-r2",
      id: t2.id,
      revision: t2.revision,
      execution: "managed",
    });

    // Claim both; leave t1 in 'claimed' (pre-launch), advance t2 to 'running'.
    const c1 = scheduler1.claimNext("worker-1")!;
    const c2 = scheduler1.claimNext("worker-1")!;
    scheduler1.markLaunching("worker-1", c2.run.id, c2.attempt.id);
    scheduler1.markRunning("worker-1", c2.run.id, c2.attempt.id, "fake-h-2");

    // Simulate process crash & restart.
    store1.close();
    clock += 5_000;

    const store2 = openStore(dbPath, {
      migrations: allMigrations,
      now: () => clock,
    });
    const workspaces2 = createWorkspaceManager({
      store: store2,
      worktreesRoot,
      now: () => clock,
    });
    const providers2 = new Map<string, Adapter>([
      ["fake", createFakeAdapter(project.id)],
    ]);
    const runs2 = createRunService({
      store: store2,
      workspaces: workspaces2,
      providers: providers2,
      now: () => clock,
    });
    const scheduler2 = createScheduler({
      store: store2,
      runs: runs2,
      workspaces: workspaces2,
      providers: providers2,
      now: () => clock,
    });

    const recovered = scheduler2.reconcileLostRuns({ treatAllAsOrphaned: true });
    expect(recovered).toHaveLength(2);
    expect(
      recovered.find((r) => r.attemptId === c1.attempt.id)?.resolution,
    ).toBe("interrupted");
    expect(
      recovered.find((r) => r.attemptId === c2.attempt.id)?.resolution,
    ).toBe("unknown");

    // Retrying t1 (interrupted before launch) is allowed immediately!
    const t1Now = store2
      .snapshot()
      .tasks.find((t) => t.id === "task-before-launch")!;
    const retryT1 = runs2.startRun("user", {
      requestId: "retry-t1",
      id: t1Now.id,
      revision: t1Now.revision,
      execution: "managed",
      retryOf: c1.attempt.id,
    });
    expect(retryT1.state).toBe("queued");

    // Retrying t2 (unknown outcome) is BLOCKED until explicitly reconciled!
    const t2Now = store2.snapshot().tasks.find((t) => t.id === "task-mid-run")!;
    expect(() =>
      runs2.startRun("user", {
        requestId: "retry-t2-blocked",
        id: t2Now.id,
        revision: t2Now.revision,
        execution: "managed",
        retryOf: c2.attempt.id,
      }),
    ).toThrow(/unknown outcome/i);

    // Explicitly reconcile c2 as failed -> retry is now unblocked!
    runs2.reconcileUnknownAttempt("user", {
      requestId: "reconcile-c2",
      attemptId: c2.attempt.id,
      resolution: "failed",
      note: "Verified no side effects occurred",
    });
    const retryT2 = runs2.startRun("user", {
      requestId: "retry-t2-ok",
      id: t2Now.id,
      revision: t2Now.revision,
      execution: "managed",
      retryOf: c2.attempt.id,
    });
    expect(retryT2.state).toBe("queued");

    store2.close();
  });

  it("blocks downstream work on cancelled/unreviewed prerequisites, deduplicates events, and invalidates stale role permissions", () => {
    const root = makeTempDir("relay-r14-deps-");
    const repoDir = path.join(root, "repo");
    const worktreesRoot = path.join(root, "wt");
    const commonDir = initRepo(repoDir);

    const store = openStore(":memory:", { migrations: allMigrations });
    const { project, role } = seedProjectAndRole(store, repoDir, commonDir);
    const workspaces = createWorkspaceManager({ store, worktreesRoot });
    const providers = new Map<string, Adapter>([
      ["fake", createFakeAdapter(project.id)],
    ]);
    const runs = createRunService({ store, workspaces, providers });
    const scheduler = createScheduler({ store, runs, workspaces, providers });

    const pred = store.request("user", "POST /projects/{id}/tasks", {
      requestId: "pred-1",
      id: project.id,
      task: {
        id: "pred-task",
        owner: role.id,
        criteria: ["Base work"],
        predecessors: [],
        scope: ["app.ts"],
        outputs: ["diff"],
        title: "Prerequisite",
      },
      execution: "managed",
      status: "ready",
    });
    const downstream = store.request("user", "POST /projects/{id}/tasks", {
      requestId: "down-1",
      id: project.id,
      task: {
        id: "down-task",
        owner: role.id,
        criteria: ["Follow-up"],
        predecessors: [pred.id],
        scope: ["app.ts"],
        outputs: ["diff"],
        title: "Downstream",
      },
      execution: "managed",
      status: "blocked",
    });

    // Unreviewed prerequisite blocks starting downstream run!
    expect(() =>
      runs.startRun("user", {
        requestId: "down-run-blocked",
        id: downstream.id,
        revision: downstream.revision,
        execution: "managed",
      }),
    ).toThrow(StoreError);

    // Start and claim pred, verify event deduplication and role-change stale permission invalidation.
    runs.startRun("user", {
      requestId: "pred-run",
      id: pred.id,
      revision: pred.revision,
      execution: "managed",
    });
    const claimed = scheduler.claimNext("worker-1")!;

    const firstEv = runs.recordProviderEvent("worker-1", {
      attemptId: claimed.attempt.id,
      providerEventId: "ev-dup-1",
      type: "decision.requested",
      summary: "Allow test execution?",
      decision: {
        id: "dec-1",
        actionDigest: "sha256:abc",
        scope: ["test"],
        expiresAt: "2026-12-14T08:00:00.000Z",
      },
    });
    expect(firstEv.deduplicated).toBe(false);
    expect(firstEv.decision?.id).toBe("dec-1");

    // Repeated providerEventId is deduplicated — zero duplicate decisions!
    const dupEv = runs.recordProviderEvent("worker-1", {
      attemptId: claimed.attempt.id,
      providerEventId: "ev-dup-1",
      type: "decision.requested",
      summary: "Allow test execution?",
      decision: {
        id: "dec-1",
        actionDigest: "sha256:abc",
        scope: ["test"],
        expiresAt: "2026-12-14T08:00:00.000Z",
      },
    });
    expect(dupEv.deduplicated).toBe(true);
    expect(store.snapshot().decisions).toHaveLength(1);

    // Editing the role invalidates any new stale permission request on the old attempt!
    store.request("user", "PATCH /roles/{id}", {
      requestId: "role-edit-1",
      id: role.id,
      revision: role.revision,
      changes: { instructions: "Updated stricter policy" },
    });
    expect(() =>
      runs.recordProviderEvent("worker-1", {
        attemptId: claimed.attempt.id,
        providerEventId: "ev-stale-perm",
        type: "decision.requested",
        summary: "Stale permission request",
        decision: {
          id: "dec-stale",
          actionDigest: "sha256:def",
          scope: ["write"],
          expiresAt: "2026-12-14T08:00:00.000Z",
        },
      }),
    ).toThrow(/Role changed after attempt started/i);

    store.close();
  });
});
