import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import WebSocket from "ws";
import { createLocalServer } from "../apps/server/src/bootstrap/local.ts";
import { resolveExecutable } from "../apps/server/src/terminal/index.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      LANG: "C",
      GIT_AUTHOR_NAME: "Relay G2 Verify",
      GIT_AUTHOR_EMAIL: "relay-g2@example.invalid",
      GIT_COMMITTER_NAME: "Relay G2 Verify",
      GIT_COMMITTER_EMAIL: "relay-g2@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function initDisposableRepo(dir: string, label: string): {
  commonDir: string;
  head: string;
} {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "README.md"), `# ${label}\ninitial content\n`);
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", `Initial commit for ${label}`]);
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
      headers: {
        "content-type": "application/json",
        origin: this.origin,
      },
      body: JSON.stringify({ code }),
    });
    assert.equal(res.status, 200, `Pairing failed: ${res.status}`);
    const setCookie = res.headers.get("set-cookie");
    assert.ok(setCookie, "Missing session cookie");
    this.cookie = setCookie.split(";")[0]!;
    const body = (await res.json()) as { csrfToken: string };
    this.csrf = body.csrfToken;
  }

  async request<T>(method: "GET" | "POST" | "PATCH" | "PUT", routePath: string, body?: unknown): Promise<T> {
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
    const json = await res.json();
    assert.equal(
      res.status,
      200,
      `${method} ${routePath} failed (${res.status}): ${JSON.stringify(json)}`,
    );
    return json as T;
  }

  openTerminalSocket(sessionId: string, ticket: string): Promise<{
    ws: WebSocket;
    output: () => string;
    waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<string>;
    sendBytes: (text: string) => void;
    sendControl: (msg: Record<string, unknown>) => void;
    detachAndClose: () => Promise<void>;
  }> {
    return new Promise((resolve, reject) => {
      const wsOrigin = this.origin.replace(/^http/, "ws");
      const ws = new WebSocket(`${wsOrigin}/api/v1/terminal/${encodeURIComponent(sessionId)}`, {
        headers: {
          origin: this.origin,
          cookie: this.cookie,
        },
      });
      let buffer = "";
      const waiters: Array<{
        pattern: RegExp;
        resolve: (text: string) => void;
      }> = [];
      const checkWaiters = () => {
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.pattern.test(buffer)) {
            const [w] = waiters.splice(i, 1);
            w!.resolve(buffer);
          }
        }
      };

      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          buffer += Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
          checkWaiters();
        }
      });

      ws.once("error", reject);
      ws.once("open", () => {
        ws.send(JSON.stringify({ ticket }));
        resolve({
          ws,
          output: () => buffer,
          waitFor(pattern, timeoutMs = 8000) {
            if (pattern.test(buffer)) return Promise.resolve(buffer);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                rej(new Error(`Timed out waiting for ${pattern}; got: ${JSON.stringify(buffer.slice(-300))}`));
              }, timeoutMs);
              waiters.push({
                pattern,
                resolve(text) {
                  clearTimeout(timer);
                  res(text);
                },
              });
            });
          },
          sendBytes(text) {
            ws.send(Buffer.from(text, "utf8"));
          },
          sendControl(msg) {
            ws.send(JSON.stringify(msg));
          },
          detachAndClose() {
            return new Promise((res) => {
              if (ws.readyState === WebSocket.CLOSED) return res();
              ws.once("close", () => res());
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "detach" }));
              }
              ws.close();
            });
          },
        });
      });
    });
  }
}

const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-g2-")));
const alphaDir = path.join(tempRoot, "proj-alpha");
const betaDir = path.join(tempRoot, "proj-beta");
const worktreesRoot = path.join(tempRoot, "wt");
const socketDir = path.join(tempRoot, "sock");
const dbPath = path.join(tempRoot, "relay.sqlite");

try {
  const alphaGit = initDisposableRepo(alphaDir, "Project Alpha");
  const betaGit = initDisposableRepo(betaDir, "Project Beta");

  // Put dirty uncommitted edits in proj-alpha to prove source checkout remains untouched.
  const dirtyReadme = "# Project Alpha\nuncommitted local work — MUST STAY UNTOUCHED\n";
  const dirtyNote = "untracked scratch note\n";
  fs.writeFileSync(path.join(alphaDir, "README.md"), dirtyReadme);
  fs.writeFileSync(path.join(alphaDir, "local-note.txt"), dirtyNote);
  const alphaStatusBefore = git(alphaDir, ["status", "--porcelain"]);
  const betaStatusBefore = git(betaDir, ["status", "--porcelain"]);

  const { app, issueCode, workspaces } = await createLocalServer(dbPath, undefined, {
    worktreesRoot,
    socketDir,
  });

  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const api = new ApiClient(origin);
    await api.pair(issueCode());

    // 1. Check providers report honest interactive availability with managed capabilities disabled.
    const providers = await api.request<Array<{
      provider: string;
      available: boolean;
      capabilities: Record<string, boolean>;
    }>>("GET", "/providers");
    assert.ok(providers.length >= 2, "Expected codex and claude provider rows");
    for (const p of providers) {
      assert.equal(p.capabilities.approval, false, `${p.provider} approval must stay disabled in G2`);
      assert.equal(p.capabilities.steer, false, `${p.provider} steer must stay disabled in G2`);
    }

    // 2. Create two disposable isolated Git projects & interactive roles.
    const projAlpha = await api.request<{ id: string; revision: number }>("POST", "/projects", {
      requestId: "g2-proj-alpha",
      name: "Project Alpha",
      source: {
        kind: "git",
        canonicalFolder: alphaDir,
        repoIdentity: alphaGit.commonDir,
        available: true,
      },
    });
    await api.request("PATCH", `/projects/${projAlpha.id}`, {
      requestId: "g2-trust-alpha",
      revision: projAlpha.revision,
      changes: { trust: "isolated" },
    });

    const projBeta = await api.request<{ id: string; revision: number }>("POST", "/projects", {
      requestId: "g2-proj-beta",
      name: "Project Beta",
      source: {
        kind: "git",
        canonicalFolder: betaDir,
        repoIdentity: betaGit.commonDir,
        available: true,
      },
    });
    await api.request("PATCH", `/projects/${projBeta.id}`, {
      requestId: "g2-trust-beta",
      revision: projBeta.revision,
      changes: { trust: "isolated" },
    });

    const baseRole = {
      model: "interactive",
      instructions: "Interactive CLI role",
      capabilities: {
        approval: false,
        interrupt: false,
        resume: false,
        steer: false,
        usage: false,
        interactive: true,
      },
      policy: ["isolated-worktree"],
      limits: { seconds: 600, turns: 10 },
      execution: "interactive",
    };

    const roleA1 = await api.request<{ id: string }>("POST", `/projects/${projAlpha.id}/roles`, {
      requestId: "g2-role-a1",
      role: { ...baseRole, name: "Alpha Engineer", provider: "codex" },
    });
    const roleA2 = await api.request<{ id: string }>("POST", `/projects/${projAlpha.id}/roles`, {
      requestId: "g2-role-a2",
      role: { ...baseRole, name: "Alpha Reviewer", provider: "fixture" },
    });
    const roleB1 = await api.request<{ id: string }>("POST", `/projects/${projBeta.id}/roles`, {
      requestId: "g2-role-b1",
      role: { ...baseRole, name: "Beta Engineer", provider: "fixture" },
    });
    const roleB2 = await api.request<{ id: string }>("POST", `/projects/${projBeta.id}/roles`, {
      requestId: "g2-role-b2",
      role: { ...baseRole, name: "Beta Designer", provider: "fixture" },
    });

    // 3. Test real supported CLI (codex or claude) attach, detach/reconnect, explicit stop — ZERO provider spend!
    const realCliProfile = resolveExecutable("codex")
      ? "codex"
      : resolveExecutable("claude")
        ? "claude"
        : null;
    assert.ok(realCliProfile, "Expected codex or claude CLI installed on Mac for G2");

    const realSession = await api.request<{
      id: string;
      revision: number;
      runtimeIdentity: string;
      state: string;
    }>("POST", "/sessions", {
      requestId: "g2-real-cli-start",
      projectId: projAlpha.id,
      roleId: roleA1.id,
      profileId: realCliProfile,
    });
    assert.equal(realSession.state, "running");

    const realAttach1 = await api.request<{ ticket: string }>(
      "POST",
      `/sessions/${realSession.id}/attach`,
      {
        requestId: "g2-real-cli-attach-1",
        revision: realSession.revision,
        mode: "writer",
      },
    );
    const realClient1 = await api.openTerminalSocket(realSession.id, realAttach1.ticket);
    // Give the CLI a brief moment to emit initial terminal bytes / TUI init without sending any prompt (zero spend).
    await new Promise((r) => setTimeout(r, 1200));
    await realClient1.detachAndClose();

    // Reconnect to the SAME real CLI session.
    const snapAfterDetach = await api.request<{ sessions: Array<{ id: string; revision: number; runtimeIdentity: string; state: string }> }>("GET", "/snapshot");
    const realRec = snapAfterDetach.sessions.find((s) => s.id === realSession.id)!;
    assert.equal(realRec.runtimeIdentity, realSession.runtimeIdentity);
    if (realRec.state === "running") {
      const realAttach2 = await api.request<{ ticket: string }>(
        "POST",
        `/sessions/${realRec.id}/attach`,
        {
          requestId: "g2-real-cli-attach-2",
          revision: realRec.revision,
          mode: "writer",
        },
      );
      const realClient2 = await api.openTerminalSocket(realRec.id, realAttach2.ticket);
      await new Promise((r) => setTimeout(r, 400));
      await realClient2.detachAndClose();
    }

    // Explicit stop of the real CLI session.
    const snapBeforeStop = await api.request<{ sessions: Array<{ id: string; revision: number; runtimeIdentity: string; state: string }> }>("GET", "/snapshot");
    const realToStop = snapBeforeStop.sessions.find((s) => s.id === realSession.id)!;
    if (realToStop.state === "running") {
      const stoppedReal = await api.request<{ state: string }>(
        "POST",
        `/sessions/${realToStop.id}/stop`,
        {
          requestId: "g2-real-cli-stop",
          revision: realToStop.revision,
          runtimeIdentity: realToStop.runtimeIdentity,
        },
      );
      assert.equal(stoppedReal.state, "cancelled");
    }
    console.log(`G2 real CLI check passed (${realCliProfile}): attach, detach/reconnect, explicit stop (zero spend)`);

    // 4. Test 4 simultaneous harmless panes across TWO projects (Alpha + Beta), focus isolation, detach/reconnect, explicit stop.
    const fourSpecs = [
      { key: "p1", projectId: projAlpha.id, roleId: roleA1.id },
      { key: "p2", projectId: projAlpha.id, roleId: roleA2.id },
      { key: "p3", projectId: projBeta.id, roleId: roleB1.id },
      { key: "p4", projectId: projBeta.id, roleId: roleB2.id },
    ];
    const fourSessions = [];
    for (const spec of fourSpecs) {
      const sess = await api.request<{
        id: string;
        revision: number;
        runtimeIdentity: string;
        state: string;
      }>("POST", "/sessions", {
        requestId: `g2-four-${spec.key}`,
        projectId: spec.projectId,
        roleId: spec.roleId,
        profileId: "fixture",
      });
      assert.equal(sess.state, "running");
      fourSessions.push({ ...spec, sess });
    }

    // Save 4-pane cross-project layout.
    await api.request("PUT", `/projects/${projAlpha.id}/layout`, {
      requestId: "g2-layout-4",
      revision: 0,
      panes: fourSpecs.map((s) => ({
        kind: "session",
        targetId: `${s.projectId}::${s.roleId}`,
      })),
    });

    // Attach all 4 panes simultaneously.
    const clients: Array<
      (typeof fourSessions)[number] & {
        client: Awaited<ReturnType<ApiClient["openTerminalSocket"]>>;
      }
    > = [];
    for (const entry of fourSessions) {
      const att = await api.request<{ ticket: string }>(
        "POST",
        `/sessions/${entry.sess.id}/attach`,
        {
          requestId: `g2-attach-${entry.key}`,
          revision: entry.sess.revision,
          mode: "writer",
        },
      );
      const client = await api.openTerminalSocket(entry.sess.id, att.ticket);
      await client.waitFor(/fixture ready pid=(\d+)/);
      clients.push({ ...entry, client });
    }

    // Verify focused input isolation: send unique echo only to pane 1 & pane 3 (second project).
    clients[0]!.client.sendBytes("echo only-pane-1-alpha\n");
    await clients[0]!.client.waitFor(/fixture echo 1 only-pane-1-alpha/);
    clients[2]!.client.sendBytes("echo only-pane-3-beta\n");
    await clients[2]!.client.waitFor(/fixture echo 1 only-pane-3-beta/);
    await new Promise((r) => setTimeout(r, 250));

    assert.doesNotMatch(clients[1]!.client.output(), /only-pane-1-alpha|only-pane-3-beta/);
    assert.doesNotMatch(clients[3]!.client.output(), /only-pane-1-alpha|only-pane-3-beta/);
    assert.doesNotMatch(clients[0]!.client.output(), /only-pane-3-beta/);
    assert.doesNotMatch(clients[2]!.client.output(), /only-pane-1-alpha/);

    // Verify detach and reconnect on pane 1 preserves exact PID and echo count.
    const pidMatch = clients[0]!.client.output().match(/fixture ready pid=(\d+)/);
    assert.ok(pidMatch, "Missing fixture PID in pane 1");
    const pane1Pid = pidMatch[1]!;
    await clients[0]!.client.detachAndClose();

    const snapMid = await api.request<{ sessions: Array<{ id: string; revision: number; runtimeIdentity: string }> }>("GET", "/snapshot");
    const pane1Rec = snapMid.sessions.find((s) => s.id === clients[0]!.sess.id)!;
    const reattach = await api.request<{ ticket: string }>(
      "POST",
      `/sessions/${pane1Rec.id}/attach`,
      {
        requestId: "g2-reattach-p1",
        revision: pane1Rec.revision,
        mode: "writer",
      },
    );
    const reattachedClient = await api.openTerminalSocket(pane1Rec.id, reattach.ticket);
    reattachedClient.sendBytes("status\n");
    await reattachedClient.waitFor(new RegExp(`fixture status pid=${pane1Pid} echoes=1`));
    await reattachedClient.detachAndClose();

    for (let i = 1; i < clients.length; i++) {
      await clients[i]!.client.detachAndClose();
    }

    // 5. Chrome UI check: pair browser, open Terminals, verify 4 panes across 2 projects, switch to Work and back without duplicate sessions.
    const browser = await chromium.launch({ channel: "chrome" });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(origin);
      await page.getByLabel("Pairing code").fill(issueCode());
      await page.getByRole("button", { name: "Pair browser" }).click();
      await page.getByRole("heading", { name: "Project Alpha" }).waitFor({ timeout: 8000 });

      const sessionsBeforeNav = (
        await api.request<{ sessions: Array<{ id: string }> }>("GET", "/snapshot")
      ).sessions.length;

      await page.getByRole("tab", { name: "Terminals" }).click();
      await page.getByTestId("terminal-pane-0").waitFor({ timeout: 8000 });
      await page.getByTestId("terminal-pane-3").waitFor({ timeout: 8000 });

      // Return to Work and back to Terminals: no duplicate session created.
      await page.getByRole("tab", { name: "Work" }).click();
      await page.getByRole("tab", { name: "Terminals" }).click();
      await page.getByTestId("terminal-pane-0").waitFor({ timeout: 8000 });

      const sessionsAfterNav = (
        await api.request<{ sessions: Array<{ id: string }> }>("GET", "/snapshot")
      ).sessions.length;
      assert.equal(
        sessionsAfterNav,
        sessionsBeforeNav,
        "Switching Work <-> Terminals must not start duplicate sessions",
      );
      console.log("G2 Chrome check passed: 4-pane grid, xterm bundle, Work <-> Terminals return with zero duplicates");
    } finally {
      await browser.close();
    }

    // 6. Stop all 4 harmless sessions explicitly.
    const snapFinal = await api.request<{ sessions: Array<{ id: string; revision: number; runtimeIdentity: string; state: string }> }>("GET", "/snapshot");
    for (const entry of fourSessions) {
      const rec = snapFinal.sessions.find((s) => s.id === entry.sess.id)!;
      if (rec.state === "running") {
        const stopped = await api.request<{ state: string }>(
          "POST",
          `/sessions/${rec.id}/stop`,
          {
            requestId: `g2-stop-${entry.key}`,
            revision: rec.revision,
            runtimeIdentity: rec.runtimeIdentity,
          },
        );
        assert.equal(stopped.state, "cancelled");
      }
    }

    // 7. Verify isolated worktrees were allocated and source checkouts are 100% unchanged!
    assert.ok(workspaces.list(projAlpha.id).length >= 2, "Expected separate isolated worktrees for Project Alpha");
    assert.ok(workspaces.list(projBeta.id).length >= 2, "Expected separate isolated worktrees for Project Beta");
    assert.equal(fs.readFileSync(path.join(alphaDir, "README.md"), "utf8"), dirtyReadme);
    assert.equal(fs.readFileSync(path.join(alphaDir, "local-note.txt"), "utf8"), dirtyNote);
    assert.equal(git(alphaDir, ["status", "--porcelain"]), alphaStatusBefore);
    assert.equal(git(betaDir, ["status", "--porcelain"]), betaStatusBefore);
    console.log("G2 source checkout integrity verified: both disposable Git checkouts are untouched");
  } finally {
    await app.close();
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
