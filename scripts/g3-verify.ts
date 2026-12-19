import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import type { Adapter } from "@relay/contracts";
import { createLocalServer } from "../apps/server/src/bootstrap/local.ts";
import { createFakeProvider } from "../apps/server/src/providers/fake/index.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      LANG: "C",
      GIT_AUTHOR_NAME: "Relay G3 Verify",
      GIT_AUTHOR_EMAIL: "relay-g3@example.invalid",
      GIT_COMMITTER_NAME: "Relay G3 Verify",
      GIT_COMMITTER_EMAIL: "relay-g3@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function initDisposableRepo(dir: string): { commonDir: string; head: string } {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "forecast.ts"), "export const thresholdDays = 5;\n");
  git(dir, ["add", "forecast.ts"]);
  git(dir, ["commit", "-m", "Initial forecast baseline"]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  const commonDir = fs.realpathSync(
    path.resolve(dir, git(dir, ["rev-parse", "--git-common-dir"])),
  );
  return { commonDir, head };
}

class ApiClient {
  cookie = "";
  csrf = "";
  constructor(private readonly origin: string) {}

  async pair(code: string) {
    const res = await fetch(`${this.origin}/api/v1/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: this.origin },
      body: JSON.stringify({ code }),
    });
    assert.equal(res.status, 200);
    this.cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const body = (await res.json()) as { csrfToken: string };
    this.csrf = body.csrfToken;
  }

  async raw(method: "GET" | "POST" | "PATCH", routePath: string, body?: unknown) {
    const headers: Record<string, string> = {
      cookie: this.cookie,
      origin: this.origin,
    };
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers["x-relay-csrf"] = this.csrf;
    }
    const res = await fetch(`${this.origin}/api/v1${routePath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  }

  async request<T>(method: "GET" | "POST" | "PATCH", routePath: string, body?: unknown): Promise<T> {
    const { status, json } = await this.raw(method, routePath, body);
    assert.equal(status, 200, `${method} ${routePath} failed (${status}): ${JSON.stringify(json)}`);
    return json as T;
  }
}

const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-g3-")));
const repoDir = path.join(tempRoot, "inventory-disposable");
const worktreesRoot = path.join(tempRoot, "wt");
const socketDir = path.join(tempRoot, "sock");
const dbPath = path.join(tempRoot, "relay.sqlite");

try {
  const repoGit = initDisposableRepo(repoDir);
  const originalForecast = fs.readFileSync(path.join(repoDir, "forecast.ts"), "utf8");
  const originalHead = git(repoDir, ["rev-parse", "HEAD"]);

  // Build deterministic zero-spend fake provider
  const fakeProvider = createFakeProvider();
  const providers = new Map<string, Adapter>([["fake", fakeProvider]]);

  // --- Phase 1: Start server, assign engineer, deny one decision, complete another with diff, review ---
  const server1 = await createLocalServer(dbPath, undefined, {
    worktreesRoot,
    socketDir,
    providers,
  });

  let projectId = "";
  let editTaskId = "";
  let editRunId = "";

  try {
    const origin = await server1.app.listen({ host: "127.0.0.1", port: 0 });
    const api = new ApiClient(origin);
    await api.pair(server1.issueCode());

    const proj = await api.request<{ id: string; revision: number }>("POST", "/projects", {
      requestId: "g3-proj",
      name: "Disposable Inventory",
      source: {
        kind: "git",
        canonicalFolder: repoDir,
        repoIdentity: repoGit.commonDir,
        available: true,
      },
    });
    projectId = proj.id;
    await api.request("PATCH", `/projects/${proj.id}`, {
      requestId: "g3-proj-trust",
      revision: proj.revision,
      changes: { trust: "isolated" },
    });

    const role = await api.request<{ id: string }>("POST", `/projects/${proj.id}/roles`, {
      requestId: "g3-role",
      role: {
        name: "Engineer",
        provider: "fake",
        model: "fake-1",
        instructions: "Summarize and make small approved edits",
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

    // 1. Read-only summary task
    const summaryTask = await api.request<{ id: string; revision: number }>(
      "POST",
      `/projects/${proj.id}/tasks`,
      {
        requestId: "g3-task-summary",
        task: {
          id: "task-summary",
          owner: role.id,
          criteria: ["Produce read-only summary"],
          predecessors: [],
          scope: ["forecast.ts"],
          outputs: ["summary"],
          title: "Summarize forecast threshold",
        },
        execution: "managed",
        status: "ready",
      },
    );
    await api.request("POST", `/tasks/${summaryTask.id}/runs`, {
      requestId: "g3-run-summary",
      revision: summaryTask.revision,
      execution: "managed",
    });
    const claimedSummary = server1.scheduler.claimNext("g3-worker");
    assert.ok(claimedSummary, "Expected scheduler to claim summary run");
    // Second claim must NOT start a duplicate process
    assert.equal(server1.scheduler.claimNext("g3-worker-2"), null);
    const finishedSummary = await server1.scheduler.executeClaimed(claimedSummary);
    assert.equal(finishedSummary.state, "succeeded");

    // Verify task moved to review (not accepted automatically) and accept explicitly
    const snapAfterSummary = await api.request<{ tasks: Array<{ id: string; revision: number; status: string }> }>("GET", "/snapshot");
    const summaryRec = snapAfterSummary.tasks.find((t) => t.id === summaryTask.id)!;
    assert.equal(summaryRec.status, "review");
    const acceptedSummary = await api.request<{ status: string }>(
      "POST",
      `/tasks/${summaryRec.id}/review`,
      {
        requestId: "g3-accept-summary",
        revision: summaryRec.revision,
        result: "accept",
        evidence: ["Summary verified"],
      },
    );
    assert.equal(acceptedSummary.status, "accepted");

    // 2. Approved edit task: deny one request (single-use), then complete edit in isolated worktree and inspect diff
    const editTask = await api.request<{ id: string; revision: number }>(
      "POST",
      `/projects/${proj.id}/tasks`,
      {
        requestId: "g3-task-edit",
        task: {
          id: "task-edit",
          owner: role.id,
          criteria: ["Update threshold to 3 days in isolated worktree"],
          predecessors: [summaryTask.id],
          scope: ["forecast.ts"],
          outputs: ["diff"],
          title: "Lower alert threshold to 3 days",
        },
        execution: "managed",
        status: "ready",
      },
    );
    editTaskId = editTask.id;

    const editRun = await api.request<{ id: string }>("POST", `/tasks/${editTask.id}/runs`, {
      requestId: "g3-run-edit",
      revision: editTask.revision,
      execution: "managed",
    });
    editRunId = editRun.id;

    const claimedEdit = server1.scheduler.claimNext("g3-worker");
    assert.ok(claimedEdit && claimedEdit.workspacePath, "Expected isolated worktree for edit run");

    // Record an approval request, DENY it via API, and verify single-use enforcement
    const decRes = server1.runs.recordProviderEvent("g3-worker", {
      attemptId: claimedEdit.attempt.id,
      providerEventId: "g3-approval-deny-1",
      type: "decision.requested",
      summary: "Allow pushing directly to remote main?",
      decision: {
        id: "dec-deny-1",
        actionDigest: "sha256:push-main",
        scope: ["git-push"],
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
    });
    assert.ok(decRes.decision);

    const denied = await api.request<{ response: string }>(
      "POST",
      `/decisions/${decRes.decision.id}/resolve`,
      {
        requestId: "g3-deny-req",
        revision: decRes.decision.revision,
        attemptId: claimedEdit.attempt.id,
        actionDigest: decRes.decision.actionDigest,
        response: "deny",
      },
    );
    assert.equal(denied.response, "deny");

    // Second resolve on same decision MUST fail (single-use)
    const doubleResolve = await api.raw("POST", `/decisions/${decRes.decision.id}/resolve`, {
      requestId: "g3-deny-req-2",
      revision: 1,
      attemptId: claimedEdit.attempt.id,
      actionDigest: decRes.decision.actionDigest,
      response: "grant",
    });
    assert.notEqual(doubleResolve.status, 200, "Decision must be single-use");

    // Apply small approved edit inside the isolated worktree ONLY (never source checkout!)
    fs.writeFileSync(
      path.join(claimedEdit.workspacePath, "forecast.ts"),
      "export const thresholdDays = 3;\n",
    );
    const finishedEdit = await server1.scheduler.executeClaimed(claimedEdit);
    assert.equal(finishedEdit.state, "succeeded");

    // Inspect the diff artifact via GET /runs/{id}/artifacts
    const artifacts = await api.request<Array<{ kind: string; result: string; contentHash: string }>>(
      "GET",
      `/runs/${editRun.id}/artifacts`,
    );
    const diffArtifact = artifacts.find((a) => a.kind === "diff");
    assert.ok(diffArtifact, "Expected diff artifact from isolated worktree");
    assert.match(diffArtifact.result, /thresholdDays = 3/);

    // Verify Chrome UI displays the task, run controls, and diff, and explicitly marks task accepted
    const browser = await chromium.launch({ channel: "chrome" });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(origin);
      await page.getByLabel("Pairing code").fill(server1.issueCode());
      await page.getByRole("button", { name: "Pair browser" }).click();
      await page.getByRole("heading", { name: "Disposable Inventory" }).waitFor({ timeout: 8000 });
      await page.getByText("Lower alert threshold to 3 days").first().click();
      await page.locator(".relay-diff").waitFor({ timeout: 8000 });
      const diffText = await page.locator(".relay-diff").innerText();
      assert.match(diffText, /thresholdDays = 3/);
    } finally {
      await browser.close();
    }

    // Explicitly accept edit task via review
    const snapBeforeAccept = await api.request<{ tasks: Array<{ id: string; revision: number; status: string }> }>("GET", "/snapshot");
    const editRec = snapBeforeAccept.tasks.find((t) => t.id === editTask.id)!;
    assert.equal(editRec.status, "review");
    const acceptedEdit = await api.request<{ status: string }>(
      "POST",
      `/tasks/${editRec.id}/review`,
      {
        requestId: "g3-accept-edit",
        revision: editRec.revision,
        result: "accept",
        evidence: [diffArtifact.contentHash],
      },
    );
    assert.equal(acceptedEdit.status, "accepted");
  } finally {
    await server1.app.close();
  }

  // --- Phase 2: Restart server and verify history, decisions, and diff artifacts survive ---
  const server2 = await createLocalServer(dbPath, undefined, {
    worktreesRoot,
    socketDir,
    providers,
  });
  try {
    const origin2 = await server2.app.listen({ host: "127.0.0.1", port: 0 });
    const api2 = new ApiClient(origin2);
    await api2.pair(server2.issueCode());

    const snapRestored = await api2.request<{
      projects: Array<{ id: string }>;
      tasks: Array<{ id: string; status: string }>;
      decisions: Array<{ id: string; response: string | null }>;
      runs: Array<{ id: string; state: string }>;
    }>("GET", "/snapshot");

    assert.ok(snapRestored.projects.some((p) => p.id === projectId));
    assert.equal(snapRestored.tasks.find((t) => t.id === editTaskId)?.status, "accepted");
    assert.equal(snapRestored.decisions.find((d) => d.id === "dec-deny-1")?.response, "deny");
    assert.equal(snapRestored.runs.find((r) => r.id === editRunId)?.state, "succeeded");

    const restoredArtifacts = await api2.request<Array<{ kind: string; result: string }>>(
      "GET",
      `/runs/${editRunId}/artifacts`,
    );
    assert.ok(restoredArtifacts.some((a) => a.kind === "diff" && a.result.includes("thresholdDays = 3")));

    // Source checkout MUST remain untouched (no automatic merge!)
    assert.equal(fs.readFileSync(path.join(repoDir, "forecast.ts"), "utf8"), originalForecast);
    assert.equal(git(repoDir, ["rev-parse", "HEAD"]), originalHead);
    console.log("G3 offline verification passed: read-only summary, denied single-use decision, isolated edit diff in Chrome, restart recovery, and untouched source checkout (zero spend)");
  } finally {
    await server2.app.close();
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
