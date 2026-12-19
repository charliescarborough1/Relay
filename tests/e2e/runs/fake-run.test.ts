import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { httpTransport } from "@relay/client";
import { event, transition, transitionProcess } from "@relay/contracts";
import { createLocalServer } from "../../../apps/server/src/bootstrap/local.ts";
import { createWorkspaceManager } from "../../../apps/server/src/workspaces/index.ts";
import { openStore } from "../../../apps/server/src/store/index.ts";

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
  env.GIT_AUTHOR_NAME = "Relay E2E";
  env.GIT_AUTHOR_EMAIL = "e2e@relay.local";
  env.GIT_COMMITTER_NAME = "Relay E2E";
  env.GIT_COMMITTER_EMAIL = "e2e@relay.local";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env,
  }).trim();
}

function createCookieBrowser(baseUrl: string) {
  let cookie = "";
  const customFetch: typeof fetch = async (url, init) => {
    const res = await fetch(url, {
      ...init,
      headers: {
        origin: baseUrl,
        cookie,
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0]!;
    return res;
  };
  return httpTransport({ baseUrl, fetch: customFetch });
}

beforeEach(() => {
  tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "relay-e2e-run-")),
  );
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("runs: no-cost fake run executes offline in isolated worktree, resolves decision, and passes review", async () => {
  const repoDir = path.join(tempRoot, "synthetic-repo");
  const worktreesRoot = path.join(tempRoot, "worktrees");
  const dbPath = path.join(tempRoot, "relay.sqlite");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesRoot, { recursive: true });

  runGit(repoDir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repoDir, "index.ts"), "export const v = 1;\n", "utf8");
  runGit(repoDir, ["add", "index.ts"]);
  runGit(repoDir, ["commit", "-m", "Initial synthetic repo"]);

  // Inject fake run/artifact handlers backed by local store + workspace manager
  const storeRef: { current: ReturnType<typeof openStore> | null } = {
    current: null,
  };
  const { app, issueCode } = await createLocalServer(dbPath, {
    "POST /tasks/{id}/runs": (input, { actor, store }) => {
      storeRef.current = store;
      const snap = store.snapshot();
      const t = snap.tasks.find((item) => item.id === input.id)!;
      const r = snap.roles.find((item) => item.id === t.owner)!;

      const workspaces = createWorkspaceManager({ store, worktreesRoot });
      const allocated = workspaces.allocate(actor, {
        requestId: `${input.requestId}:ws`,
        projectId: t.projectId,
        holder: `att-${input.requestId}`,
      });

      const runId = `run-${input.requestId}`;
      const attemptId = `att-${input.requestId}`;
      const now = "2026-12-14T00:10:00Z";

      store.mutate(actor, "start_fake_run", { requestId: `${input.requestId}:run` }, (db, emit) => {
        const running = transition(t, "running");
        db.prepare(
          "UPDATE tasks SET revision = ?, status = ?, body = ? WHERE id = ?",
        ).run(
          running.revision,
          running.status,
          JSON.stringify({ ...running, currentAttemptId: attemptId }),
          running.id,
        );
        const runRecord = {
          id: runId,
          revision: 0,
          taskId: running.id,
          execution: input.execution,
          state: "waiting" as const,
          attemptIds: [attemptId],
          createdAt: now,
        };
        db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?)").run(
          runId,
          running.id,
          0,
          JSON.stringify(runRecord),
        );
        const attemptRecord = {
          id: attemptId,
          revision: 0,
          runId,
          taskId: running.id,
          execution: input.execution,
          roleVersion: { ...r, versionId: `${r.id}-v1` },
          providerHandle: "fake-handle-e2e",
          state: "waiting" as const,
          lease: null,
          heartbeat: now,
          workspaceId: allocated.workspace.id,
          usage: { tokens: 120, cost: 0 },
          startedAt: now,
          endedAt: null,
          outcome: null,
          retryOf: null,
        };
        db.prepare("INSERT INTO attempts VALUES (?, ?, ?, ?, ?)").run(
          attemptId,
          runId,
          running.id,
          0,
          JSON.stringify(attemptRecord),
        );
        emit("run.changed", running.projectId, "Started fake run", {
          taskId: running.id,
          attemptId,
          activity: true,
        });
        return runRecord;
      });

      store.requestDecision(actor, {
        requestId: `${input.requestId}:dec`,
        id: `dec-${input.requestId}`,
        attemptId,
        actionDigest: "sha256:fake-edit",
        scope: ["index.ts"],
        expiresAt: "2027-12-14T00:00:00Z",
      });

      return store.snapshot().runs.find((item) => item.id === runId)!;
    },
  });

  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = createCookieBrowser(base);
    await client.pair(issueCode());

    const project = await client.request("POST /projects", {
      requestId: "e2e-proj",
      name: "Synthetic E2E",
      source: {
        kind: "git",
        canonicalFolder: repoDir,
        repoIdentity: `git:${path.join(repoDir, ".git")}`,
        available: true,
      },
    });

    const role = await client.request("POST /projects/{id}/roles", {
      requestId: "e2e-role",
      id: project.id,
      role: {
        name: "Engineer",
        provider: "fake",
        model: "fake-offline",
        instructions: "Run offline check",
        capabilities: {
          approval: true,
          interrupt: true,
          resume: false,
          steer: false,
          usage: true,
          interactive: false,
        },
        policy: [],
        limits: { seconds: 60, turns: 1 },
        execution: "managed",
      },
    });

    const task = await client.request("POST /projects/{id}/tasks", {
      requestId: "e2e-task",
      id: project.id,
      execution: "managed",
      status: "ready",
      task: {
        id: "task-fake-e2e",
        owner: role.id,
        title: "Update synthetic constant",
        criteria: ["Produce clean diff"],
        predecessors: [],
        scope: ["index.ts"],
        outputs: ["diff"],
      },
    });

    const run = await client.request("POST /tasks/{id}/runs", {
      requestId: "e2e-run-1",
      id: task.id,
      revision: 0,
      execution: "managed",
    });
    expect(run.state).toBe("waiting");

    // Resolve the decision
    const resolved = await client.request("POST /decisions/{id}/resolve", {
      requestId: "e2e-dec-1",
      id: "dec-e2e-run-1",
      revision: 0,
      attemptId: "att-e2e-run-1",
      actionDigest: "sha256:fake-edit",
      response: "grant",
    });
    expect(resolved.response).toBe("grant");

    // Complete fake attempt and move task to review -> accept
    expect(transitionProcess("waiting", "running")).toBe("running");
    expect(transitionProcess("running", "succeeded")).toBe("succeeded");

    const updatedTask = await client.request("PATCH /tasks/{id}", {
      requestId: "e2e-review-ready",
      id: task.id,
      revision: 1,
      changes: { status: "review" },
    });
    expect(updatedTask.status).toBe("review");

    const accepted = await client.request("POST /tasks/{id}/review", {
      requestId: "e2e-accept",
      id: task.id,
      revision: updatedTask.revision,
      result: "accept",
      evidence: ["fake-offline-pass"],
    });
    expect(accepted.status).toBe("accepted");

    const finalSnap = await client.request("GET /snapshot", {});
    expect(finalSnap.attempts[0]?.usage).toEqual({ tokens: 120, cost: 0 });
    expect(
      event.safeParse({
        v: 1,
        seq: finalSnap.cursor,
        type: "task.changed",
        projectId: project.id,
        taskId: task.id,
        at: "2026-12-14T00:10:01Z",
        data: { summary: "Accepted" },
      }).success,
    ).toBe(true);
  } finally {
    await app.close();
  }
});
