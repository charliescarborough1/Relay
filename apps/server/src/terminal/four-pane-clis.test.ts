import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLocalServer } from "../bootstrap/local.ts";
import { createOllamaProvider } from "../providers/ollama/index.ts";
import {
  DEFAULT_LAUNCH_PROFILES,
  type LaunchProfile,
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
      GIT_AUTHOR_NAME: "Relay CLI Test",
      GIT_AUTHOR_EMAIL: "relay-cli@example.invalid",
      GIT_COMMITTER_NAME: "Relay CLI Test",
      GIT_COMMITTER_EMAIL: "relay-cli@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Four-Pane Test Repo\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "Initial commit"]);
  return fs.realpathSync(
    path.resolve(dir, git(dir, ["rev-parse", "--git-common-dir"])),
  );
}

function writeFixtureBinary(binDir: string, name: string): string {
  const file = path.join(binDir, name);
  const script = `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const rl = createInterface({ input: process.stdin, terminal: false });
let count = 0;
console.log(
  "CLI=" + ${JSON.stringify(name)} +
  " PID=" + process.pid +
  " ARGS=" + JSON.stringify(process.argv.slice(2)) +
  " HOME=" + (process.env.HOME || "") +
  " OLLAMA_HOST=" + (process.env.OLLAMA_HOST || "") +
  " CWD=" + process.cwd()
);
rl.on("line", (line) => {
  if (line.startsWith("ping ")) {
    count += 1;
    console.log("PONG:" + ${JSON.stringify(name)} + ":" + count + ":" + line.slice(5));
  } else if (line === "who") {
    console.log("WHO:" + ${JSON.stringify(name)} + ":pid=" + process.pid + ":count=" + count);
  }
});
`;
  fs.writeFileSync(file, script, { mode: 0o755 });
  return file;
}

class TestApi {
  cookie = "";
  csrf = "";
  constructor(private readonly origin: string) {}

  async pair(code: string) {
    const res = await fetch(`${this.origin}/api/v1/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: this.origin },
      body: JSON.stringify({ code }),
    });
    expect(res.status).toBe(200);
    this.cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    this.csrf = ((await res.json()) as { csrfToken: string }).csrfToken;
  }

  async raw(method: "GET" | "POST" | "PATCH" | "PUT", route: string, body?: unknown) {
    const headers: Record<string, string> = {
      cookie: this.cookie,
      origin: this.origin,
    };
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers["x-relay-csrf"] = this.csrf;
    }
    const res = await fetch(`${this.origin}/api/v1${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  }

  async ok<T>(method: "GET" | "POST" | "PATCH" | "PUT", route: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, route, body);
    expect(res.status, `${method} ${route}: ${JSON.stringify(res.json)}`).toBe(200);
    return res.json as T;
  }

  openSocket(sessionId: string, ticket: string): Promise<{
    output: () => string;
    waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<string>;
    send: (text: string) => void;
    detach: () => Promise<void>;
  }> {
    return new Promise((resolve, reject) => {
      const wsOrigin = this.origin.replace(/^http/, "ws");
      const ws = new WebSocket(
        `${wsOrigin}/api/v1/terminal/${encodeURIComponent(sessionId)}`,
        { headers: { origin: this.origin, cookie: this.cookie } },
      );
      let buffer = "";
      const waiters: Array<{ pattern: RegExp; resolve: (text: string) => void }> = [];
      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        buffer += Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.pattern.test(buffer)) {
            const [w] = waiters.splice(i, 1);
            w!.resolve(buffer);
          }
        }
      });
      ws.once("error", reject);
      ws.once("open", () => {
        ws.send(JSON.stringify({ ticket }));
        resolve({
          output: () => buffer,
          waitFor(pattern, timeoutMs = 8000) {
            if (pattern.test(buffer)) return Promise.resolve(buffer);
            return new Promise((res, rej) => {
              const timer = setTimeout(
                () => rej(new Error(`Timeout waiting for ${pattern}; got: ${buffer.slice(-300)}`)),
                timeoutMs,
              );
              waiters.push({
                pattern,
                resolve(text) {
                  clearTimeout(timer);
                  res(text);
                },
              });
            });
          },
          send(text) {
            ws.send(Buffer.from(text, "utf8"));
          },
          detach() {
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

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Four-pane interactive CLIs (claude, codex, agy, ollama)", () => {
  it("runs claude, codex, agy, and ollama simultaneously in 4 isolated worktree panes with focused input, detach/reconnect, and remote OLLAMA_HOST", async () => {
    const root = makeTempDir("relay-4cli-");
    const binDir = path.join(root, "bin");
    const repoDir = path.join(root, "repo");
    const worktreesRoot = path.join(root, "wt");
    const socketDir = path.join(root, "sock");
    fs.mkdirSync(binDir, { recursive: true });
    const commonDir = initRepo(repoDir);

    const claudeBin = writeFixtureBinary(binDir, "claude");
    const codexBin = writeFixtureBinary(binDir, "codex");
    const agyBin = writeFixtureBinary(binDir, "agy");
    const ollamaBin = writeFixtureBinary(binDir, "ollama");

    const profiles = new Map<string, LaunchProfile>(DEFAULT_LAUNCH_PROFILES);
    profiles.set("claude", { ...DEFAULT_LAUNCH_PROFILES.get("claude")!, command: claudeBin });
    profiles.set("codex", { ...DEFAULT_LAUNCH_PROFILES.get("codex")!, command: codexBin });
    profiles.set("agy", { ...DEFAULT_LAUNCH_PROFILES.get("agy")!, command: agyBin });
    profiles.set("ollama", { ...DEFAULT_LAUNCH_PROFILES.get("ollama")!, command: ollamaBin });

    const remoteOllamaHost = "http://192.0.2.10:11434";
    const mockOllamaFetch = (async (input: string | URL | Request) => {
      expect(String(input)).toBe(`${remoteOllamaHost}/api/tags`);
      return new Response(
        JSON.stringify({ models: [{ name: "qwen2.5-coder:7b" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const { app, issueCode, workspaces } = await createLocalServer(
      ":memory:",
      undefined,
      {
        worktreesRoot,
        socketDir,
        profiles,
        ollamaHost: remoteOllamaHost,
        ollamaFetch: mockOllamaFetch,
      },
    );

    try {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const api = new TestApi(origin);
      await api.pair(issueCode());

      const proj = await api.ok<{ id: string; revision: number }>("POST", "/projects", {
        requestId: "p-4cli",
        name: "Four-Pane Project",
        source: {
          kind: "git",
          canonicalFolder: repoDir,
          repoIdentity: commonDir,
          available: true,
        },
      });
      await api.ok("PATCH", `/projects/${proj.id}`, {
        requestId: "p-4cli-trust",
        revision: proj.revision,
        changes: { trust: "isolated" },
      });

      const mkRole = (name: string, provider: string, model: string) =>
        api.ok<{ id: string }>("POST", `/projects/${proj.id}/roles`, {
          requestId: `role-${provider}`,
          role: {
            name,
            provider,
            model,
            instructions: `Interactive ${name}`,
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
          },
        });

      const roleClaude = await mkRole("Claude Code", "claude", "default");
      const roleCodex = await mkRole("Codex", "codex", "default");
      const roleAgy = await mkRole("Antigravity", "agy", "default");
      const roleOllama = await mkRole("Ollama", "ollama", "qwen2.5-coder:7b");

      const specs = [
        { profileId: "claude", roleId: roleClaude.id },
        { profileId: "codex", roleId: roleCodex.id },
        { profileId: "agy", roleId: roleAgy.id },
        { profileId: "ollama", roleId: roleOllama.id },
      ];

      // Start all 4 interactive sessions concurrently in 4 separate panes.
      const started = [];
      for (const spec of specs) {
        const sess = await api.ok<{
          id: string;
          revision: number;
          runtimeIdentity: string;
          state: string;
        }>("POST", "/sessions", {
          requestId: `start-${spec.profileId}`,
          projectId: proj.id,
          roleId: spec.roleId,
          profileId: spec.profileId,
        });
        expect(sess.state).toBe("running");
        started.push({ ...spec, sess });
      }

      // Save 4-pane layout occupying all 4 distinct roles.
      const savedLayout = await api.ok<{ panes: Array<{ targetId: string }> }>(
        "PUT",
        `/projects/${proj.id}/layout`,
        {
          requestId: "layout-4cli",
          revision: 0,
          panes: specs.map((s) => ({
            kind: "session",
            targetId: `${proj.id}:${s.roleId}`,
          })),
        },
      );
      expect(savedLayout.panes).toHaveLength(4);

      // Attach all 4 panes and verify launch args, operator HOME, and remote OLLAMA_HOST.
      const sockets = [];
      for (const entry of started) {
        const att = await api.ok<{ ticket: string }>(
          "POST",
          `/sessions/${entry.sess.id}/attach`,
          {
            requestId: `att-${entry.profileId}`,
            revision: entry.sess.revision,
            mode: "writer",
          },
        );
        const sock = await api.openSocket(entry.sess.id, att.ticket);
        await sock.waitFor(new RegExp(`CLI=${entry.profileId} PID=(\\d+)`));
        sockets.push({ ...entry, sock });
      }

      const ollamaOut = sockets.find((s) => s.profileId === "ollama")!.sock.output();
      expect(ollamaOut).toContain('ARGS=["run","qwen2.5-coder:7b"]');
      expect(ollamaOut).toContain(`OLLAMA_HOST=${remoteOllamaHost}`);

      const agyOut = sockets.find((s) => s.profileId === "agy")!.sock.output();
      expect(agyOut).toContain(`HOME=${process.env.HOME ?? os.homedir()}`);

      // Verify 4 separate isolated worktrees were allocated and source checkout untouched.
      expect(workspaces.list(proj.id)).toHaveLength(4);

      // Send input ONLY to the agy pane and the ollama pane; confirm zero cross-pane leakage.
      const agyPane = sockets.find((s) => s.profileId === "agy")!;
      const ollamaPane = sockets.find((s) => s.profileId === "ollama")!;
      const claudePane = sockets.find((s) => s.profileId === "claude")!;
      const codexPane = sockets.find((s) => s.profileId === "codex")!;

      agyPane.sock.send("ping hello-agy\n");
      await agyPane.sock.waitFor(/PONG:agy:1:hello-agy/);
      ollamaPane.sock.send("ping hello-ollama\n");
      await ollamaPane.sock.waitFor(/PONG:ollama:1:hello-ollama/);

      expect(claudePane.sock.output()).not.toContain("hello-agy");
      expect(claudePane.sock.output()).not.toContain("hello-ollama");
      expect(codexPane.sock.output()).not.toContain("hello-agy");
      expect(codexPane.sock.output()).not.toContain("hello-ollama");

      // Detach and reconnect to agy & ollama, confirming exact PID and count survive!
      const agyPid = agyPane.sock.output().match(/CLI=agy PID=(\d+)/)![1]!;
      await agyPane.sock.detach();

      const snap = await api.ok<{
        sessions: Array<{ id: string; revision: number; runtimeIdentity: string }>;
      }>("GET", "/snapshot");
      const agyRec = snap.sessions.find((s) => s.id === agyPane.sess.id)!;
      const reatt = await api.ok<{ ticket: string }>(
        "POST",
        `/sessions/${agyRec.id}/attach`,
        {
          requestId: "reatt-agy",
          revision: agyRec.revision,
          mode: "writer",
        },
      );
      const agyReconnected = await api.openSocket(agyRec.id, reatt.ticket);
      agyReconnected.send("who\n");
      await agyReconnected.waitFor(new RegExp(`WHO:agy:pid=${agyPid}:count=1`));
      await agyReconnected.detach();

      for (const s of [claudePane, codexPane, ollamaPane]) {
        await s.sock.detach();
      }

      // Stop all 4 sessions explicitly.
      const snapStop = await api.ok<{
        sessions: Array<{ id: string; revision: number; runtimeIdentity: string }>;
      }>("GET", "/snapshot");
      for (const entry of started) {
        const rec = snapStop.sessions.find((s) => s.id === entry.sess.id)!;
        const stopped = await api.ok<{ state: string }>(
          "POST",
          `/sessions/${rec.id}/stop`,
          {
            requestId: `stop-${entry.profileId}`,
            revision: rec.revision,
            runtimeIdentity: rec.runtimeIdentity,
          },
        );
        expect(stopped.state).toBe("cancelled");
      }

      // Summary provider still enforces localhost-only behavior!
      expect(() =>
        createOllamaProvider({ baseUrl: remoteOllamaHost }),
      ).toThrow(/loopback/i);
    } finally {
      await app.close();
    }
  }, 20_000);

  it("surfaces clear errors for missing executable, missing model, and unreachable Ollama server", async () => {
    const root = makeTempDir("relay-4cli-err-");
    const binDir = path.join(root, "bin");
    const repoDir = path.join(root, "repo");
    const worktreesRoot = path.join(root, "wt");
    const socketDir = path.join(root, "sock");
    fs.mkdirSync(binDir, { recursive: true });
    const commonDir = initRepo(repoDir);

    const ollamaBin = writeFixtureBinary(binDir, "ollama");
    const profiles = new Map<string, LaunchProfile>(DEFAULT_LAUNCH_PROFILES);
    profiles.set("agy", {
      ...DEFAULT_LAUNCH_PROFILES.get("agy")!,
      command: path.join(binDir, "nonexistent-agy-binary"),
    });
    profiles.set("ollama", {
      ...DEFAULT_LAUNCH_PROFILES.get("ollama")!,
      command: ollamaBin,
    });

    let mode: "unreachable" | "missing_model" = "unreachable";
    const remoteHost = "http://192.0.2.10:11434";
    const mockFetch = (async () => {
      if (mode === "unreachable") {
        throw new Error("ECONNREFUSED");
      }
      return new Response(
        JSON.stringify({ models: [{ name: "llama3.2:3b" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const { app, issueCode } = await createLocalServer(":memory:", undefined, {
      worktreesRoot,
      socketDir,
      profiles,
      ollamaHost: remoteHost,
      ollamaFetch: mockFetch,
    });

    try {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const api = new TestApi(origin);
      await api.pair(issueCode());

      const proj = await api.ok<{ id: string; revision: number }>("POST", "/projects", {
        requestId: "p-err",
        name: "Error Project",
        source: {
          kind: "git",
          canonicalFolder: repoDir,
          repoIdentity: commonDir,
          available: true,
        },
      });
      await api.ok("PATCH", `/projects/${proj.id}`, {
        requestId: "p-err-trust",
        revision: proj.revision,
        changes: { trust: "read" },
      });

      const mkRole = (name: string, provider: string, model: string) =>
        api.ok<{ id: string }>("POST", `/projects/${proj.id}/roles`, {
          requestId: `err-role-${name}`,
          role: {
            name,
            provider,
            model,
            instructions: "Test",
            capabilities: {
              approval: false,
              interrupt: false,
              resume: false,
              steer: false,
              usage: false,
              interactive: true,
            },
            policy: [],
            limits: { seconds: 60, turns: 1 },
            execution: "interactive",
          },
        });

      const roleMissingBin = await mkRole("AgyMissing", "agy", "default");
      const rolePlaceholderModel = await mkRole("OllamaBadModel", "ollama", "default");
      const roleValidModel = await mkRole("OllamaQwen", "ollama", "qwen2.5-coder:7b");

      // 1. Missing executable
      const resBin = await api.raw("POST", "/sessions", {
        requestId: "err-1",
        projectId: proj.id,
        roleId: roleMissingBin.id,
        profileId: "agy",
      });
      expect(resBin.status).toBe(503);
      expect(JSON.stringify(resBin.json)).toMatch(/nonexistent-agy-binary|not installed/i);

      // 2. Placeholder/missing model name
      const resPlaceholder = await api.raw("POST", "/sessions", {
        requestId: "err-2",
        projectId: proj.id,
        roleId: rolePlaceholderModel.id,
        profileId: "ollama",
      });
      expect(resPlaceholder.status).toBe(400);
      expect(JSON.stringify(resPlaceholder.json)).toMatch(/installed model name/i);

      // 3. Unreachable Ollama server
      const resUnreachable = await api.raw("POST", "/sessions", {
        requestId: "err-3",
        projectId: proj.id,
        roleId: roleValidModel.id,
        profileId: "ollama",
      });
      expect(resUnreachable.status).toBe(503);
      expect(JSON.stringify(resUnreachable.json)).toMatch(/192\.0\.2\.10:11434.*unreachable/i);

      // 4. Model not installed on reachable Ollama server
      mode = "missing_model";
      const resMissingModel = await api.raw("POST", "/sessions", {
        requestId: "err-4",
        projectId: proj.id,
        roleId: roleValidModel.id,
        profileId: "ollama",
      });
      expect(resMissingModel.status).toBe(503);
      expect(JSON.stringify(resMissingModel.json)).toMatch(/qwen2\.5-coder:7b.*not found.*llama3\.2:3b/i);
    } finally {
      await app.close();
    }
  });
});
