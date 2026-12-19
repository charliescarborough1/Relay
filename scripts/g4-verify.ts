import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import type { Adapter } from "@relay/contracts";
import { createLocalServer } from "../apps/server/src/bootstrap/local.ts";
import { computePlanFingerprint } from "../apps/server/src/planner/index.ts";
import { createClaudeProvider } from "../apps/server/src/providers/claude/index.ts";
import { createCodexProvider } from "../apps/server/src/providers/codex/index.ts";
import { createFakeProvider } from "../apps/server/src/providers/fake/index.ts";
import { createOllamaProvider } from "../apps/server/src/providers/ollama/index.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      LANG: "C",
      GIT_AUTHOR_NAME: "Relay G4 Verify",
      GIT_AUTHOR_EMAIL: "relay-g4@example.invalid",
      GIT_COMMITTER_NAME: "Relay G4 Verify",
      GIT_COMMITTER_EMAIL: "relay-g4@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function initDisposableInventoryRepo(dir: string): {
  commonDir: string;
  head: string;
} {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(
    path.join(dir, "forecast.ts"),
    "export const alertDays = 5;\nexport function shouldWarn(daysLeft: number) { return daysLeft < alertDays; }\n",
  );
  fs.writeFileSync(
    path.join(dir, "banner.tsx"),
    "export function WarningBanner() { return null; }\n",
  );
  git(dir, ["add", "forecast.ts", "banner.tsx"]);
  git(dir, ["commit", "-m", "Initial Inventory App baseline"]);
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

const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-g4-")));
const repoDir = path.join(tempRoot, "inventory-app");
const worktreesRoot = path.join(tempRoot, "wt");
const socketDir = path.join(tempRoot, "sock");
const dbPath = path.join(tempRoot, "relay.sqlite");

try {
  const repoGit = initDisposableInventoryRepo(repoDir);
  const originalForecast = fs.readFileSync(path.join(repoDir, "forecast.ts"), "utf8");
  const originalHead = git(repoDir, ["rev-parse", "HEAD"]);

  // Deterministic offline loopback Ollama fetch mock for the local-only summary trial
  const mockOllama = createOllamaProvider({
    model: "llama3.2:3b",
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({ models: [{ name: "llama3.2:3b" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/chat")) {
        return new Response(
          JSON.stringify({
            message: {
              role: "assistant",
              content:
                "Forecast threshold updated to 3 days in isolated worktree; combined review accepted. Next: merge candidate branch after operator sign-off.",
            },
            done: true,
            prompt_eval_count: 42,
            eval_count: 24,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  const providers = new Map<string, Adapter>([
    ["fake", createFakeProvider()],
    [
      "codex",
      createCodexProvider({
        checkAvailability: async () => ({
          available: false,
          reason: "Offline G4 verification (live Codex pending user authorization)",
        }),
      }),
    ],
    [
      "claude",
      createClaudeProvider({
        checkAvailability: async () => ({
          available: false,
          reason: "Offline G4 verification (live Claude Code pending user authorization)",
        }),
      }),
    ],
    ["ollama", mockOllama],
  ]);

  const server = await createLocalServer(dbPath, undefined, {
    worktreesRoot,
    socketDir,
    providers,
    ollama: mockOllama,
  });

  try {
    const origin = await server.app.listen({ host: "127.0.0.1", port: 0 });
    const api = new ApiClient(origin);
    await api.pair(server.issueCode());

    // 1. Verify honest provider capability matrix
    const matrix = await api.request<Array<{
      provider: string;
      available: boolean;
      capabilities: Record<string, boolean>;
    }>>("GET", "/providers");
    assert.deepEqual(
      matrix.map((m) => m.provider).sort(),
      ["agy", "claude", "codex", "fake", "ollama"],
    );
    const ollamaRow = matrix.find((m) => m.provider === "ollama")!;
    assert.equal(ollamaRow.available, true);
    assert.equal(typeof ollamaRow.capabilities.interactive, "boolean");
    assert.equal(ollamaRow.capabilities.approval, false);

    // 2. Create Inventory App project (isolated trust, manual note preserved)
    const proj = await api.request<{ id: string; revision: number }>("POST", "/projects", {
      requestId: "g4-proj",
      name: "Inventory App",
      source: {
        kind: "git",
        canonicalFolder: repoDir,
        repoIdentity: repoGit.commonDir,
        available: true,
      },
    });
    const projReady = await api.request<{ id: string; revision: number }>("PATCH", `/projects/${proj.id}`, {
      requestId: "g4-proj-config",
      revision: proj.revision,
      changes: {
        trust: "isolated",
        remoteAllowed: false,
        manualNote: "Operator note: keep 3-day threshold exact.",
      },
    });

    const mkRole = (name: string) =>
      api.request<{ id: string }>("POST", `/projects/${proj.id}/roles`, {
        requestId: `g4-role-${name}`,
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
    const engineer = await mkRole("Engineer");
    const designer = await mkRole("Designer");
    const reviewer = await mkRole("Reviewer");

    // 3. Plan proposal, edit before approval, stale fingerprint rejection, exact fingerprint approval
    const initialSteps = [
      {
        id: "forecast",
        owner: engineer.id,
        criteria: ["Warn when projected stock drops below 3 days"],
        predecessors: [],
        scope: ["forecast.ts"],
        outputs: ["diff"],
        title: "Implement 3-day stock forecast",
      },
      {
        id: "warning-ui",
        owner: designer.id,
        criteria: ["Display shift-manager warning banner"],
        predecessors: [],
        scope: ["banner.tsx"],
        outputs: ["diff"],
        title: "Build shift-manager warning UI",
      },
      {
        id: "combined-review",
        owner: reviewer.id,
        criteria: ["Verify combined diff including exact-threshold case"],
        predecessors: ["forecast", "warning-ui"],
        scope: ["forecast.ts", "banner.tsx"],
        outputs: ["review"],
        title: "Combined review of forecast and warning UI",
      },
    ];

    const proposed = await api.request<{ id: string; revision: number }>(
      "POST",
      `/projects/${proj.id}/plans`,
      {
        requestId: "g4-propose",
        objective: "Warn shift managers when projected stock drops below three days",
        steps: initialSteps,
      },
    );
    const staleFp = computePlanFingerprint(
      "Warn shift managers when projected stock drops below three days",
      initialSteps,
    );

    const edited = await api.request<{ id: string; revision: number }>(
      "PATCH",
      `/plans/${proposed.id}`,
      {
        requestId: "g4-edit-plan",
        revision: proposed.revision,
        objective: "Warn shift managers when projected stock drops below 3 days (exact <= 3)",
        steps: initialSteps,
      },
    );

    // Stale fingerprint MUST be rejected
    const staleRes = await api.raw("POST", `/plans/${edited.id}/approve`, {
      requestId: "g4-approve-stale",
      revision: edited.revision,
      fingerprint: staleFp,
    });
    assert.equal(staleRes.status, 409);

    const freshFp = computePlanFingerprint(
      "Warn shift managers when projected stock drops below 3 days (exact <= 3)",
      initialSteps,
    );
    const approved = await api.request<{ id: string; status: string }>(
      "POST",
      `/plans/${edited.id}/approve`,
      {
        requestId: "g4-approve-ok",
        revision: edited.revision,
        fingerprint: freshFp,
      },
    );
    assert.equal(approved.status, "approved");

    // 4. Fan out both independent tasks; take over warning-ui mid-run while forecast continues!
    const snap1 = await api.request<{ tasks: Array<{ id: string; revision: number; status: string }> }>("GET", "/snapshot");
    const forecastTask = snap1.tasks.find((t) => t.id === "forecast")!;
    const uiTask = snap1.tasks.find((t) => t.id === "warning-ui")!;
    assert.equal(forecastTask.status, "ready");
    assert.equal(uiTask.status, "ready");
    assert.equal(snap1.tasks.find((t) => t.id === "combined-review")?.status, "blocked");

    await api.request("POST", `/tasks/${forecastTask.id}/runs`, {
      requestId: "g4-run-forecast",
      revision: forecastTask.revision,
      execution: "managed",
    });
    const uiRun = await api.request<{ id: string; revision: number }>("POST", `/tasks/${uiTask.id}/runs`, {
      requestId: "g4-run-ui",
      revision: uiTask.revision,
      execution: "managed",
    });

    const claimedForecast = server.scheduler.claimNext("g4-worker")!;
    const claimedUi = server.scheduler.claimNext("g4-worker")!;
    assert.ok(claimedForecast.workspacePath && claimedUi.workspacePath);
    assert.notEqual(claimedForecast.workspacePath, claimedUi.workspacePath);

    // Take over warning-ui mid-run -> cancels only warning-ui automation; forecast stays untouched!
    const uiRunRec = server.runs.findRun(uiRun.id)!;
    await api.request("POST", `/runs/${uiRunRec.id}/actions`, {
      requestId: "g4-takeover-ui",
      revision: uiRunRec.revision,
      action: "takeover",
    });

    // Forecast edits its isolated worktree and completes -> moves to review
    fs.writeFileSync(
      path.join(claimedForecast.workspacePath, "forecast.ts"),
      "export const alertDays = 3;\nexport function shouldWarn(daysLeft: number) { return daysLeft <= alertDays; }\n",
    );
    const forecastFinished = await server.scheduler.executeClaimed(claimedForecast);
    assert.equal(forecastFinished.state, "succeeded");

    // Complete taken-over warning-ui manually and accept forecast
    const snap2 = await api.request<{ tasks: Array<{ id: string; revision: number; status: string }> }>("GET", "/snapshot");
    const fRev = snap2.tasks.find((t) => t.id === "forecast")!;
    const uManual = snap2.tasks.find((t) => t.id === "warning-ui")!;
    await api.request("POST", `/tasks/${fRev.id}/review`, {
      requestId: "g4-accept-forecast",
      revision: fRev.revision,
      result: "accept",
      evidence: ["Forecast diff verified"],
    });
    await api.request("POST", `/tasks/${uManual.id}/review`, {
      requestId: "g4-accept-ui",
      revision: uManual.revision,
      result: "accept",
      evidence: ["Manual UI takeover completed"],
    });

    // 5. Combined review automatically unblocks, sees actual candidate diff artifact, requests 1 revision, then accepts!
    const ctx = server.review.assembleReviewContext("combined-review");
    assert.ok(ctx.artifacts.some((a) => a.kind === "diff" && a.result.includes("alertDays = 3")));

    const snap3 = await api.request<{ tasks: Array<{ id: string; revision: number; status: string }> }>("GET", "/snapshot");
    const revTask = snap3.tasks.find((t) => t.id === "combined-review")!;
    assert.equal(revTask.status, "ready");
    const revRunning = await api.request<{ id: string; revision: number }>("PATCH", `/tasks/${revTask.id}`, {
      requestId: "g4-rev-run",
      revision: revTask.revision,
      changes: { status: "running" },
    });
    const revInReview = await api.request<{ id: string; revision: number }>("PATCH", `/tasks/${revRunning.id}`, {
      requestId: "g4-rev-review",
      revision: revRunning.revision,
      changes: { status: "review" },
    });

    // Request 1 revision (within bounded maxRevisions = 1), then complete and accept
    const revChanges = await api.request<{ id: string; revision: number; status: string }>(
      "POST",
      `/tasks/${revInReview.id}/review`,
      {
        requestId: "g4-rev-changes",
        revision: revInReview.revision,
        result: "changes",
        evidence: ["Double-check missing-history case"],
      },
    );
    assert.equal(revChanges.status, "ready");

    const revRun2 = await api.request<{ id: string; revision: number }>("PATCH", `/tasks/${revChanges.id}`, {
      requestId: "g4-rev-run2",
      revision: revChanges.revision,
      changes: { status: "running" },
    });
    const revReview2 = await api.request<{ id: string; revision: number }>("PATCH", `/tasks/${revRun2.id}`, {
      requestId: "g4-rev-review2",
      revision: revRun2.revision,
      changes: { status: "review" },
    });
    await api.request("POST", `/tasks/${revReview2.id}/review`, {
      requestId: "g4-rev-accept",
      revision: revReview2.revision,
      result: "accept",
      evidence: ["Combined diff verified"],
    });

    const snapDone = await api.request<{ plans: Array<{ id: string; status: string }> }>("GET", "/snapshot");
    assert.equal(snapDone.plans.find((p) => p.id === approved.id)?.status, "accepted");

    // 6. Local-only trial (remoteAllowed = false): propose summary via loopback Ollama, verify manualNote preserved until explicit accept!
    const diffArtifact = ctx.artifacts.find((a) => a.kind === "diff")!;
    const proposedSummary = await server.summaries.propose("you", {
      requestId: "g4-sum-propose",
      projectId: proj.id,
      model: "llama3.2:3b",
      evidence: [{ kind: "diff", id: diffArtifact.id }],
    });
    assert.equal(proposedSummary.status, "proposed");
    assert.equal(
      server.store.snapshot().projects.find((p) => p.id === proj.id)?.manualNote,
      "Operator note: keep 3-day threshold exact.",
    );

    const acceptedSummary = server.summaries.accept("you", {
      requestId: "g4-sum-accept",
      id: proposedSummary.id,
      revision: proposedSummary.revision,
      projectRevision: projReady.revision,
    });
    assert.equal(acceptedSummary.proposal.status, "accepted");
    assert.match(
      server.store.snapshot().projects.find((p) => p.id === proj.id)?.manualNote ?? "",
      /Forecast threshold updated to 3 days/,
    );

    // 7. Chrome UI check on accepted hybrid plan
    const browser = await chromium.launch({ channel: "chrome" });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(origin);
      await page.getByLabel("Pairing code").fill(server.issueCode());
      await page.getByRole("button", { name: "Pair browser" }).click();
      await page.getByRole("heading", { name: "Inventory App" }).waitFor({ timeout: 8000 });
      await page.getByText(/Forecast threshold updated to 3 days/).waitFor({ timeout: 8000 });
    } finally {
      await browser.close();
    }

    // Source checkout MUST remain untouched (zero push, zero auto-merge!)
    assert.equal(fs.readFileSync(path.join(repoDir, "forecast.ts"), "utf8"), originalForecast);
    assert.equal(git(repoDir, ["rev-parse", "HEAD"]), originalHead);
    console.log("G4 hybrid workflow verification passed: Inventory App plan/edit/approve, parallel fan-out + mid-run takeover, combined diff review + bounded revision, local-only Ollama summary + provenance, Chrome UI, untouched source checkout (zero spend)");
  } finally {
    await server.app.close();
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
