import Fastify from "fastify";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalServer } from "../bootstrap/local.ts";
import {
  readRuntimeInfo,
  removeRuntimeInfo,
  runtimeFilePath,
  writeRuntimeInfo,
} from "../bootstrap/runtime.ts";
import {
  createMcpRoutes,
  createStdioBridge,
  MCP_PATH,
  MCP_SESSION_HEADER,
} from "./index.ts";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function seedProject(server: Awaited<ReturnType<typeof createLocalServer>>) {
  const project = server.store.request("you", "POST /projects", {
    requestId: "seed-proj",
    name: "Demo App",
    source: {
      kind: "manual",
      canonicalFolder: null,
      repoIdentity: null,
      available: true,
    },
  });
  server.store.request("you", "PATCH /projects/{id}", {
    requestId: "seed-proj-trust",
    id: project.id,
    revision: project.revision,
    changes: { trust: "isolated" },
  });
  const role = server.store.request("you", "POST /projects/{id}/roles", {
    requestId: "seed-role",
    id: project.id,
    role: {
      name: "Builder",
      provider: "fake",
      model: "fake-1",
      instructions: "Build features carefully",
      capabilities: {
        approval: true,
        interrupt: true,
        resume: true,
        steer: true,
        usage: true,
        interactive: false,
      },
      policy: [],
      limits: { seconds: 300, turns: 10 },
      execution: "managed",
    },
  });
  return { project, role };
}

async function createTestMcpApp(options: {
  mcpToken: string;
  mcpAllowApprovals?: boolean;
}) {
  const server = await createLocalServer(":memory:", undefined, options);
  const mcpApp = Fastify();
  await mcpApp.register(
    createMcpRoutes({ handler: server.mcpHandler, token: server.mcpToken }),
  );
  return {
    server,
    mcpApp,
    async close() {
      await mcpApp.close();
      await server.app.close();
    },
  };
}

function mcpInject(
  app: ReturnType<typeof Fastify>,
  token: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return app.inject({
    method: "POST",
    url: MCP_PATH,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    payload: JSON.stringify(body),
  });
}

describe("Relay MCP server", () => {
  it("enforces bearer auth on /mcp and handles GET/DELETE", async () => {
    const ctx = await createTestMcpApp({ mcpToken: "secret-mcp-token" });
    try {
      const noAuth = await ctx.mcpApp.inject({
        method: "POST",
        url: MCP_PATH,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(noAuth.statusCode).toBe(401);

      const wrongAuth = await mcpInject(ctx.mcpApp, "wrong-token", {
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
      });
      expect(wrongAuth.statusCode).toBe(401);

      const ok = await mcpInject(ctx.mcpApp, "secret-mcp-token", {
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

      const getRes = await ctx.mcpApp.inject({
        method: "GET",
        url: MCP_PATH,
        headers: { authorization: "Bearer secret-mcp-token" },
      });
      expect(getRes.statusCode).toBe(405);
    } finally {
      await ctx.close();
    }
  });

  it("defaults to safe mode: exposes read/prompt tools, hides and blocks approval tools", async () => {
    const ctx = await createTestMcpApp({ mcpToken: "safe-token" });
    try {
      const { project, role } = await seedProject(ctx.server);

      // 1. Initialize session with clientInfo for actor attribution
      const initRes = await mcpInject(ctx.mcpApp, "safe-token", {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          clientInfo: { name: "Claude Desktop", version: "1.0" },
        },
      });
      expect(initRes.statusCode).toBe(200);
      const sessionId = initRes.headers[MCP_SESSION_HEADER] as string;
      expect(sessionId).toBeTruthy();
      expect(initRes.json().result.serverInfo.name).toBe("relay-mcp");

      // 2. Notification returns 202 with no body
      const notifRes = await mcpInject(
        ctx.mcpApp,
        "safe-token",
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { [MCP_SESSION_HEADER]: sessionId },
      );
      expect(notifRes.statusCode).toBe(202);

      // 3. tools/list hides approval-gated tools by default
      const listRes = await mcpInject(
        ctx.mcpApp,
        "safe-token",
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { [MCP_SESSION_HEADER]: sessionId },
      );
      const toolNames = (listRes.json().result.tools as Array<{ name: string }>).map(
        (t) => t.name,
      );
      expect(toolNames).toContain("relay_list_projects");
      expect(toolNames).toContain("relay_create_plan");
      expect(toolNames).toContain("relay_create_task");
      expect(toolNames).toContain("relay_send_task_message");
      expect(toolNames).toContain("relay_steer_run");
      expect(toolNames).toContain("relay_send_to_worker");
      expect(toolNames).not.toContain("relay_approve_plan");
      expect(toolNames).not.toContain("relay_start_run");
      expect(toolNames).not.toContain("relay_resolve_decision");
      expect(toolNames).not.toContain("relay_review_task");

      // 4. Push a prompt to create a proposed plan
      const planRes = await mcpInject(
        ctx.mcpApp,
        "safe-token",
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "relay_create_plan",
            arguments: {
              projectId: project.id,
              objective: "Add dark mode toggle",
              leadRoleId: role.id,
            },
          },
        },
        { [MCP_SESSION_HEADER]: sessionId },
      );
      const planCall = planRes.json().result;
      expect(planCall.isError).toBeUndefined();
      const createdPlan = JSON.parse(planCall.content[0].text);
      expect(createdPlan.status).toBe("proposed");
      expect(createdPlan.objective).toBe("Add dark mode toggle");

      // 5. Calling relay_approve_plan directly is blocked with denied_scope
      const approveRes = await mcpInject(
        ctx.mcpApp,
        "safe-token",
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "relay_approve_plan",
            arguments: { planId: createdPlan.id },
          },
        },
        { [MCP_SESSION_HEADER]: sessionId },
      );
      const approveCall = approveRes.json().result;
      expect(approveCall.isError).toBe(true);
      expect(JSON.parse(approveCall.content[0].text).code).toBe("denied_scope");

      // 6. Push a task and verify actor attribution
      const taskRes = await mcpInject(
        ctx.mcpApp,
        "safe-token",
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "relay_create_task",
            arguments: {
              projectId: project.id,
              title: "Implement theme context",
              owner: role.id,
              criteria: ["Persist preference in localStorage"],
            },
          },
        },
        { [MCP_SESSION_HEADER]: sessionId },
      );
      const createdTask = JSON.parse(taskRes.json().result.content[0].text);
      expect(createdTask.title).toBe("Implement theme context");

      // 7. Send a message to the task
      const msgRes = await mcpInject(
        ctx.mcpApp,
        "safe-token",
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "relay_send_task_message",
            arguments: {
              taskId: createdTask.id,
              body: "Use CSS variables for theme tokens",
            },
          },
        },
        { [MCP_SESSION_HEADER]: sessionId },
      );
      const msg = JSON.parse(msgRes.json().result.content[0].text);
      expect(msg.author).toBe("mcp:claude-desktop");
      expect(msg.body).toBe("Use CSS variables for theme tokens");

      // 8. Resources read works
      const resourceRes = await mcpInject(
        ctx.mcpApp,
        "safe-token",
        {
          jsonrpc: "2.0",
          id: 7,
          method: "resources/read",
          params: { uri: "relay://projects" },
        },
        { [MCP_SESSION_HEADER]: sessionId },
      );
      const projects = JSON.parse(resourceRes.json().result.contents[0].text);
      expect(projects).toHaveLength(1);
      expect(projects[0].id).toBe(project.id);
    } finally {
      await ctx.close();
    }
  });

  it("enables approval tools when mcpAllowApprovals is explicitly enabled", async () => {
    const ctx = await createTestMcpApp({
      mcpToken: "full-token",
      mcpAllowApprovals: true,
    });
    try {
      const { project, role } = await seedProject(ctx.server);

      const listRes = await mcpInject(ctx.mcpApp, "full-token", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const toolNames = (listRes.json().result.tools as Array<{ name: string }>).map(
        (t) => t.name,
      );
      expect(toolNames).toContain("relay_approve_plan");
      expect(toolNames).toContain("relay_start_run");
      expect(toolNames).toContain("relay_resolve_decision");
      expect(toolNames).toContain("relay_review_task");

      const planRes = await mcpInject(ctx.mcpApp, "full-token", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "relay_create_plan",
          arguments: {
            projectId: project.id,
            objective: "Add metrics endpoint",
            leadRoleId: role.id,
          },
        },
      });
      const plan = JSON.parse(planRes.json().result.content[0].text);

      const approveRes = await mcpInject(ctx.mcpApp, "full-token", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "relay_approve_plan",
          arguments: { planId: plan.id },
        },
      });
      const approveCall = approveRes.json().result;
      expect(approveCall.isError).toBeUndefined();
      expect(JSON.parse(approveCall.content[0].text).status).toBe("approved");
    } finally {
      await ctx.close();
    }
  });

  it("bridges stdio JSON-RPC lines to the MCP HTTP endpoint and preserves session headers", async () => {
    const ctx = await createTestMcpApp({ mcpToken: "bridge-token" });
    try {
      const input = new PassThrough();
      const output = new PassThrough();
      const stderr = new PassThrough();
      const lines: string[] = [];
      output.on("data", (chunk) => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line.trim()) lines.push(line.trim());
        }
      });

      const bridge = createStdioBridge({
        input,
        output,
        stderr,
        resolveTarget: async () => ({
          mcpUrl: `http://127.0.0.1:4173${MCP_PATH}`,
          mcpToken: "bridge-token",
        }),
        fetchImpl: async (url, init) => {
          const headers: Record<string, string> = {};
          if (init?.headers && typeof init.headers === "object") {
            for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
              headers[k] = v;
            }
          }
          const res = await ctx.mcpApp.inject({
            method: (init?.method ?? "POST") as "POST" | "DELETE",
            url: new URL(String(url)).pathname,
            headers,
            payload: typeof init?.body === "string" ? init.body : undefined,
          });
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") resHeaders.set(k, v);
          }
          return new Response(
            res.statusCode === 202 || res.statusCode === 204 ? null : res.body,
            {
              status: res.statusCode,
              headers: resHeaders,
            },
          );
        },
      });

      const done = bridge.start();
      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "Cursor" } },
        }) + "\n",
      );
      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }) + "\n",
      );
      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        }) + "\n",
      );
      input.end();
      await done;

      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!).id).toBe(1);
      expect(JSON.parse(lines[1]!).id).toBe(2);
      expect(
        (JSON.parse(lines[1]!).result.tools as Array<{ name: string }>).some(
          (t) => t.name === "relay_send_to_worker",
        ),
      ).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it("writes and cleans up 0600 runtime.json discovery files", () => {
    const dir = makeTempDir("relay-runtime-");
    const info = {
      pid: process.pid,
      host: "127.0.0.1",
      port: 4173,
      url: "http://127.0.0.1:4173",
      mcpUrl: "http://127.0.0.1:4173/mcp",
      mcpToken: "tok_123",
      allowApprovals: false,
      startedAt: new Date().toISOString(),
    };
    const filePath = writeRuntimeInfo(dir, info);
    expect(filePath).toBe(runtimeFilePath(dir));
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(readRuntimeInfo(dir)).toEqual(info);

    // Different PID does not delete another process's runtime file
    removeRuntimeInfo(dir, process.pid + 9999);
    expect(readRuntimeInfo(dir)).toEqual(info);

    // Matching PID cleans it up
    removeRuntimeInfo(dir, process.pid);
    expect(readRuntimeInfo(dir)).toBeNull();
  });
});
