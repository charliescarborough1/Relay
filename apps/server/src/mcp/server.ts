import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  routes as routeContracts,
  type Input,
  type Output,
  type Route,
} from "@relay/contracts";
import type { Handlers } from "../http/index.ts";
import { computePlanFingerprint } from "../planner/index.ts";
import { fail, StoreError } from "../store/errors.ts";
import type { Store } from "../store/index.ts";
import type { TerminalManager } from "../terminal/index.ts";
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  JSON_RPC_ERRORS,
  MCP_PROTOCOL_VERSIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpResourceDefinition,
  type McpToolDefinition,
  type McpToolResult,
} from "./types.ts";

export interface McpServerOptions {
  store: Store;
  handlers: Handlers;
  terminal: Pick<TerminalManager, "sendInput">;
  allowApprovals?: boolean;
  serverVersion?: string;
}

export interface McpContext {
  actor: string;
  clientName?: string;
}

interface ToolSpec {
  name: string;
  description: string;
  requiresApprovalPermission: boolean;
  inputSchema: Record<string, unknown>;
  schema: z.ZodType;
  execute: (args: unknown, ctx: McpContext) => Promise<unknown> | unknown;
}

const MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: "relay://projects",
    name: "Relay Projects",
    description: "All tracked projects in the local Relay workspace",
    mimeType: "application/json",
  },
  {
    uri: "relay://summaries",
    name: "Relay Project Summaries",
    description: "Status summaries and needs-input counters for all projects",
    mimeType: "application/json",
  },
  {
    uri: "relay://snapshot",
    name: "Relay Workspace Snapshot",
    description: "Full Relay snapshot (projects, roles, plans, tasks, runs, sessions, decisions)",
    mimeType: "application/json",
  },
];

function sanitizeClientName(name: string | undefined): string {
  if (!name) return "mcp";
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned ? `mcp:${cleaned}` : "mcp";
}

function asTextResult(payload: unknown, isError = false): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function jsonRpcOk(id: JsonRpcResponse["id"], result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcErr(
  id: JsonRpcResponse["id"],
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

export function createMcpHandler(options: McpServerOptions) {
  const {
    store,
    handlers,
    terminal,
    allowApprovals = false,
    serverVersion = "0.1.0",
  } = options;

  async function invokeRoute<K extends Route>(
    actor: string,
    key: K,
    rawInput: unknown,
  ): Promise<Output<K>> {
    const parsed = routeContracts[key].input.safeParse(rawInput);
    if (!parsed.success) {
      fail("invalid_input", z.prettifyError(parsed.error));
    }
    const handler = handlers[key];
    const result = handler
      ? await handler(parsed.data as never, { actor, store })
      : store.request(actor, key, parsed.data as Input<Route>);
    return routeContracts[key].output.parse(result) as Output<K>;
  }

  const tools: ToolSpec[] = [
    // --- Read tools (always enabled) ---
    {
      name: "relay_list_projects",
      description: "List all tracked projects in the local Relay workspace.",
      requiresApprovalPermission: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      schema: z.strictObject({}),
      execute: (_args, ctx) => invokeRoute(ctx.actor, "GET /projects", {}),
    },
    {
      name: "relay_get_summaries",
      description: "Get status summaries and needs-input counters across all Relay projects.",
      requiresApprovalPermission: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      schema: z.strictObject({}),
      execute: (_args, ctx) => invokeRoute(ctx.actor, "GET /summaries", {}),
    },
    {
      name: "relay_get_project",
      description:
        "Get detailed state for a single project including its roles (workers), plans, tasks, runs, active terminal sessions, and pending decisions.",
      requiresApprovalPermission: false,
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string", description: "Relay project ID" },
        },
        required: ["projectId"],
        additionalProperties: false,
      },
      schema: z.strictObject({ projectId: z.string().min(1) }),
      execute: (args) => {
        const { projectId } = args as { projectId: string };
        const snap = store.snapshot();
        const project =
          snap.projects.find((p) => p.id === projectId) ??
          fail("not_found", `Project '${projectId}' not found`);
        const tasks = snap.tasks.filter((t) => t.projectId === projectId);
        const taskIds = new Set(tasks.map((t) => t.id));
        const runs = snap.runs.filter((r) => taskIds.has(r.taskId));
        const runIds = new Set(runs.map((r) => r.id));
        const attempts = snap.attempts.filter((a) => runIds.has(a.runId));
        const attemptIds = new Set(attempts.map((a) => a.id));
        return {
          project,
          roles: snap.roles.filter((r) => r.projectId === projectId),
          plans: snap.plans.filter((p) => p.projectId === projectId),
          tasks,
          runs,
          sessions: snap.sessions.filter((s) => s.projectId === projectId),
          decisions: snap.decisions.filter((d) => attemptIds.has(d.attemptId)),
        };
      },
    },
    {
      name: "relay_list_roles",
      description: "List worker roles configured for a Relay project.",
      requiresApprovalPermission: false,
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string", description: "Relay project ID" },
        },
        required: ["projectId"],
        additionalProperties: false,
      },
      schema: z.strictObject({ projectId: z.string().min(1) }),
      execute: (args, ctx) => {
        const { projectId } = args as { projectId: string };
        return invokeRoute(ctx.actor, "GET /projects/{id}/roles", { id: projectId });
      },
    },
    {
      name: "relay_list_providers",
      description: "List available AI coding providers and their capabilities in Relay.",
      requiresApprovalPermission: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      schema: z.strictObject({}),
      execute: (_args, ctx) => invokeRoute(ctx.actor, "GET /providers", {}),
    },
    {
      name: "relay_get_run_artifacts",
      description: "List diff and output artifacts produced by a Relay run.",
      requiresApprovalPermission: false,
      inputSchema: {
        type: "object",
        properties: {
          runId: { type: "string", description: "Relay run ID" },
        },
        required: ["runId"],
        additionalProperties: false,
      },
      schema: z.strictObject({ runId: z.string().min(1) }),
      execute: (args, ctx) => {
        const { runId } = args as { runId: string };
        return invokeRoute(ctx.actor, "GET /runs/{id}/artifacts", { id: runId });
      },
    },

    // --- Prompt & dispatch tools (safe default: no auto-approval) ---
    {
      name: "relay_create_plan",
      description:
        "Push an objective/prompt to a Relay project to generate a proposed build plan. By default, plans remain proposed until approved by a human in the Relay UI.",
      requiresApprovalPermission: false,
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string", description: "Target Relay project ID" },
          objective: { type: "string", description: "Prompt or objective for the project" },
          leadRoleId: { type: "string", description: "Optional lead worker role ID" },
          delegationMode: {
            type: "string",
            enum: ["auto", "single", "parallel"],
            description: "Delegation strategy across workers",
          },
          feedback: { type: "string", description: "Optional extra instructions or constraints" },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["projectId", "objective"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        projectId: z.string().min(1),
        objective: z.string().min(1),
        leadRoleId: z.string().min(1).optional(),
        delegationMode: z.enum(["auto", "single", "parallel"]).optional(),
        feedback: z.string().optional(),
        requestId: z.string().min(1).optional(),
      }),
      execute: (args, ctx) => {
        const input = args as {
          projectId: string;
          objective: string;
          leadRoleId?: string;
          delegationMode?: "auto" | "single" | "parallel";
          feedback?: string;
          requestId?: string;
        };
        return invokeRoute(ctx.actor, "POST /projects/{id}/plans/generate", {
          requestId: input.requestId ?? `mcp-plan-${randomUUID()}`,
          id: input.projectId,
          objective: input.objective,
          ...(input.leadRoleId ? { leadRoleId: input.leadRoleId } : {}),
          ...(input.delegationMode ? { delegationMode: input.delegationMode } : {}),
          ...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
        });
      },
    },
    {
      name: "relay_create_task",
      description:
        "Create a task assigned to a worker role on a Relay project.",
      requiresApprovalPermission: false,
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string", description: "Target Relay project ID" },
          title: { type: "string", description: "Short task title" },
          owner: { type: "string", description: "Worker role ID that owns the task" },
          criteria: {
            type: "array",
            items: { type: "string" },
            description: "Acceptance criteria / instructions",
          },
          outputs: {
            type: "array",
            items: { type: "string" },
            description: "Expected output files or deliverables",
          },
          execution: {
            type: "string",
            enum: ["managed", "local", "interactive"],
            description: "Execution mode (default: managed)",
          },
          status: {
            type: "string",
            enum: ["draft", "blocked", "ready"],
            description: "Initial task status (default: draft)",
          },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["projectId", "title", "owner"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        projectId: z.string().min(1),
        title: z.string().min(1),
        owner: z.string().min(1),
        criteria: z.array(z.string().min(1)).optional(),
        outputs: z.array(z.string().min(1)).optional(),
        execution: z.enum(["managed", "local", "interactive"]).optional(),
        status: z.enum(["draft", "blocked", "ready"]).optional(),
        requestId: z.string().min(1).optional(),
      }),
      execute: (args, ctx) => {
        const input = args as {
          projectId: string;
          title: string;
          owner: string;
          criteria?: string[];
          outputs?: string[];
          execution?: "managed" | "local" | "interactive";
          status?: "draft" | "blocked" | "ready";
          requestId?: string;
        };
        return invokeRoute(ctx.actor, "POST /projects/{id}/tasks", {
          requestId: input.requestId ?? `mcp-task-${randomUUID()}`,
          id: input.projectId,
          task: {
            id: `step-${randomUUID().slice(0, 8)}`,
            title: input.title,
            owner: input.owner,
            predecessors: [],
            scope: [],
            criteria:
              input.criteria && input.criteria.length > 0
                ? input.criteria
                : [input.title],
            outputs: input.outputs ?? [],
          },
          execution: input.execution ?? "managed",
          status: input.status ?? "draft",
        });
      },
    },
    {
      name: "relay_send_task_message",
      description: "Send a prompt or message to a Relay task's conversation stream.",
      requiresApprovalPermission: false,
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "Target Relay task ID" },
          body: { type: "string", description: "Prompt or message content" },
          audience: {
            type: "string",
            description: "Target audience/role (default: 'workers')",
          },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["taskId", "body"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        taskId: z.string().min(1),
        body: z.string().min(1),
        audience: z.string().min(1).optional(),
        requestId: z.string().min(1).optional(),
      }),
      execute: (args, ctx) => {
        const input = args as {
          taskId: string;
          body: string;
          audience?: string;
          requestId?: string;
        };
        return invokeRoute(ctx.actor, "POST /tasks/{id}/messages", {
          requestId: input.requestId ?? `mcp-msg-${randomUUID()}`,
          id: input.taskId,
          audience: input.audience ?? "workers",
          body: input.body,
        });
      },
    },
    {
      name: "relay_steer_run",
      description:
        "Push a steering prompt to an active managed worker run, or interrupt/resume/cancel it.",
      requiresApprovalPermission: false,
      inputSchema: {
        type: "object",
        properties: {
          runId: { type: "string", description: "Target Relay run ID" },
          action: {
            type: "string",
            enum: ["steer", "interrupt", "resume", "cancel"],
            description: "Control action to apply to the run",
          },
          prompt: {
            type: "string",
            description: "Steering prompt or context (required when action is 'steer')",
          },
          revision: {
            type: "integer",
            description: "Optional run revision (auto-resolved from current state if omitted)",
          },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["runId", "action"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        runId: z.string().min(1),
        action: z.enum(["steer", "interrupt", "resume", "cancel"]),
        prompt: z.string().min(1).optional(),
        revision: z.number().int().nonnegative().optional(),
        requestId: z.string().min(1).optional(),
      }),
      execute: (args, ctx) => {
        const input = args as {
          runId: string;
          action: "steer" | "interrupt" | "resume" | "cancel";
          prompt?: string;
          revision?: number;
          requestId?: string;
        };
        if (input.action === "steer" && !input.prompt) {
          fail("invalid_input", "prompt is required when action is 'steer'");
        }
        const current =
          store.snapshot().runs.find((r) => r.id === input.runId) ??
          fail("not_found", `Run '${input.runId}' not found`);
        return invokeRoute(ctx.actor, "POST /runs/{id}/actions", {
          requestId: input.requestId ?? `mcp-run-act-${randomUUID()}`,
          id: input.runId,
          revision: input.revision ?? current.revision,
          action: input.action,
          ...(input.prompt ? { context: input.prompt } : {}),
        });
      },
    },
    {
      name: "relay_send_to_worker",
      description:
        "Push a prompt directly into a live interactive terminal worker session. Specify sessionId directly, or pass projectId (and optional roleId) to target the project's active worker pane.",
      requiresApprovalPermission: false,
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Interactive terminal session ID" },
          projectId: {
            type: "string",
            description: "Project ID to resolve an active interactive worker session",
          },
          roleId: {
            type: "string",
            description: "Optional worker role ID when resolving by projectId",
          },
          prompt: { type: "string", description: "Prompt text to send to the worker pane" },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        sessionId: z.string().min(1).optional(),
        projectId: z.string().min(1).optional(),
        roleId: z.string().min(1).optional(),
        prompt: z.string().min(1),
        requestId: z.string().min(1).optional(),
      }),
      execute: (args, ctx) => {
        const input = args as {
          sessionId?: string;
          projectId?: string;
          roleId?: string;
          prompt: string;
          requestId?: string;
        };
        let targetSessionId = input.sessionId;
        if (!targetSessionId) {
          if (!input.projectId) {
            fail(
              "invalid_input",
              "Provide either sessionId or projectId to target a worker session",
            );
          }
          const snap = store.snapshot();
          const live = snap.sessions.find(
            (s) =>
              s.projectId === input.projectId &&
              (!input.roleId || s.roleId === input.roleId) &&
              (s.state === "running" || s.state === "waiting"),
          );
          if (!live) {
            fail(
              "not_found",
              `No active interactive worker session found for project '${input.projectId}'${input.roleId ? ` and role '${input.roleId}'` : ""}`,
            );
          }
          targetSessionId = live.id;
        }
        return terminal.sendInput(ctx.actor, {
          requestId: input.requestId ?? `mcp-send-${randomUUID()}`,
          id: targetSessionId,
          text: input.prompt,
        });
      },
    },
    {
      name: "relay_update_draft",
      description: "Update the saved prompt draft for a Relay project.",
      requiresApprovalPermission: false,
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string", description: "Target Relay project ID" },
          body: { type: "string", description: "Draft prompt text" },
          route: { type: "string", description: "Target route/view (default: 'workspace')" },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["projectId", "body"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        projectId: z.string().min(1),
        body: z.string().max(100000),
        route: z.string().min(1).optional(),
        requestId: z.string().min(1).optional(),
      }),
      execute: async (args, ctx) => {
        const input = args as {
          projectId: string;
          body: string;
          route?: string;
          requestId?: string;
        };
        const current = await invokeRoute(ctx.actor, "GET /projects/{id}/draft", {
          id: input.projectId,
        });
        return invokeRoute(ctx.actor, "PUT /projects/{id}/draft", {
          requestId: input.requestId ?? `mcp-draft-${randomUUID()}`,
          id: input.projectId,
          revision: current.revision,
          body: input.body,
          route: input.route ?? current.route ?? "workspace",
        });
      },
    },

    // --- Opt-in approval & execution tools (disabled by default) ---
    {
      name: "relay_approve_plan",
      description:
        "Approve a proposed Relay build plan and optionally dispatch its tasks to workers. Requires Relay to be started with --mcp-allow-approvals.",
      requiresApprovalPermission: true,
      inputSchema: {
        type: "object",
        properties: {
          planId: { type: "string", description: "Proposed plan ID" },
          dispatch: {
            type: "boolean",
            description: "Automatically dispatch ready managed/local tasks",
          },
          sendToInteractivePanes: {
            type: "boolean",
            description: "Send interactive tasks to live worker terminal panes",
          },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["planId"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        planId: z.string().min(1),
        dispatch: z.boolean().optional(),
        sendToInteractivePanes: z.boolean().optional(),
        requestId: z.string().min(1).optional(),
      }),
      execute: (args, ctx) => {
        const input = args as {
          planId: string;
          dispatch?: boolean;
          sendToInteractivePanes?: boolean;
          requestId?: string;
        };
        const plan =
          store.snapshot().plans.find((p) => p.id === input.planId) ??
          fail("not_found", `Plan '${input.planId}' not found`);
        return invokeRoute(ctx.actor, "POST /plans/{id}/approve", {
          requestId: input.requestId ?? `mcp-approve-${randomUUID()}`,
          id: plan.id,
          revision: plan.revision,
          fingerprint: computePlanFingerprint(plan.objective, plan.steps),
          ...(input.dispatch !== undefined ? { dispatch: input.dispatch } : {}),
          ...(input.sendToInteractivePanes !== undefined
            ? { sendToInteractivePanes: input.sendToInteractivePanes }
            : {}),
        });
      },
    },
    {
      name: "relay_start_run",
      description:
        "Start a managed or local run for a ready task. Requires Relay to be started with --mcp-allow-approvals.",
      requiresApprovalPermission: true,
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "Ready task ID" },
          execution: {
            type: "string",
            enum: ["managed", "local", "interactive"],
            description: "Execution mode (defaults to task's configured execution)",
          },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        taskId: z.string().min(1),
        execution: z.enum(["managed", "local", "interactive"]).optional(),
        requestId: z.string().min(1).optional(),
      }),
      execute: (args, ctx) => {
        const input = args as {
          taskId: string;
          execution?: "managed" | "local" | "interactive";
          requestId?: string;
        };
        const task =
          store.snapshot().tasks.find((t) => t.id === input.taskId) ??
          fail("not_found", `Task '${input.taskId}' not found`);
        return invokeRoute(ctx.actor, "POST /tasks/{id}/runs", {
          requestId: input.requestId ?? `mcp-run-${randomUUID()}`,
          id: task.id,
          revision: task.revision,
          execution: input.execution ?? task.execution,
        });
      },
    },
    {
      name: "relay_resolve_decision",
      description:
        "Grant or deny a pending worker approval decision. Requires Relay to be started with --mcp-allow-approvals.",
      requiresApprovalPermission: true,
      inputSchema: {
        type: "object",
        properties: {
          decisionId: { type: "string", description: "Pending decision ID" },
          response: { type: "string", enum: ["grant", "deny"] },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["decisionId", "response"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        decisionId: z.string().min(1),
        response: z.enum(["grant", "deny"]),
        requestId: z.string().min(1).optional(),
      }),
      execute: (args, ctx) => {
        const input = args as {
          decisionId: string;
          response: "grant" | "deny";
          requestId?: string;
        };
        const decision =
          store.snapshot().decisions.find((d) => d.id === input.decisionId) ??
          fail("not_found", `Decision '${input.decisionId}' not found`);
        return invokeRoute(ctx.actor, "POST /decisions/{id}/resolve", {
          requestId: input.requestId ?? `mcp-decision-${randomUUID()}`,
          id: decision.id,
          revision: decision.revision,
          attemptId: decision.attemptId,
          actionDigest: decision.actionDigest,
          response: input.response,
        });
      },
    },
    {
      name: "relay_review_task",
      description:
        "Accept or request changes on a completed task. Requires Relay to be started with --mcp-allow-approvals.",
      requiresApprovalPermission: true,
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "Task ID under review" },
          result: { type: "string", enum: ["accept", "changes"] },
          evidence: {
            type: "array",
            items: { type: "string" },
            description: "Evidence or review notes",
          },
          requestId: { type: "string", description: "Optional idempotency key" },
        },
        required: ["taskId", "result"],
        additionalProperties: false,
      },
      schema: z.strictObject({
        taskId: z.string().min(1),
        result: z.enum(["accept", "changes"]),
        evidence: z.array(z.string().min(1)).optional(),
        requestId: z.string().min(1).optional(),
      }),
      execute: (args, ctx) => {
        const input = args as {
          taskId: string;
          result: "accept" | "changes";
          evidence?: string[];
          requestId?: string;
        };
        const task =
          store.snapshot().tasks.find((t) => t.id === input.taskId) ??
          fail("not_found", `Task '${input.taskId}' not found`);
        return invokeRoute(ctx.actor, "POST /tasks/{id}/review", {
          requestId: input.requestId ?? `mcp-review-${randomUUID()}`,
          id: task.id,
          revision: task.revision,
          result: input.result,
          evidence: input.evidence ?? [],
        });
      },
    },
  ];

  const toolMap = new Map<string, ToolSpec>(tools.map((t) => [t.name, t]));

  function listTools(): McpToolDefinition[] {
    return tools
      .filter((t) => allowApprovals || !t.requiresApprovalPermission)
      .map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      }));
  }

  async function handleMessage(
    raw: unknown,
    ctx: McpContext,
    onClientIdentified?: (actor: string, clientName?: string) => void,
  ): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return jsonRpcErr(
        null,
        JSON_RPC_ERRORS.INVALID_REQUEST,
        "Expected a JSON-RPC 2.0 object",
      );
    }
    const req = raw as Partial<JsonRpcRequest>;
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return jsonRpcErr(
        id,
        JSON_RPC_ERRORS.INVALID_REQUEST,
        "Invalid JSON-RPC 2.0 request",
      );
    }

    // Notifications (no id) do not receive a JSON-RPC response.
    if (!hasId) {
      return null;
    }

    const params =
      req.params && typeof req.params === "object" && !Array.isArray(req.params)
        ? req.params
        : {};

    switch (req.method) {
      case "initialize": {
        const requestedVersion =
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : DEFAULT_MCP_PROTOCOL_VERSION;
        const protocolVersion = (
          MCP_PROTOCOL_VERSIONS as readonly string[]
        ).includes(requestedVersion)
          ? requestedVersion
          : DEFAULT_MCP_PROTOCOL_VERSION;
        const clientInfo =
          params.clientInfo && typeof params.clientInfo === "object"
            ? (params.clientInfo as Record<string, unknown>)
            : undefined;
        const clientName =
          typeof clientInfo?.name === "string" ? clientInfo.name : undefined;
        const actor = sanitizeClientName(clientName);
        onClientIdentified?.(actor, clientName);

        return jsonRpcOk(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: "relay-mcp",
            version: serverVersion,
          },
          instructions: allowApprovals
            ? "Connected to local Relay workspace with full approval permissions enabled."
            : "Connected to local Relay workspace in safe mode (read, plan/task creation, and worker prompting enabled; plan approvals and decision grants remain human-only in the Relay UI).",
        });
      }

      case "ping":
        return jsonRpcOk(id, {});

      case "tools/list":
        return jsonRpcOk(id, { tools: listTools() });

      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const tool = toolMap.get(name);
        if (!tool) {
          return jsonRpcErr(
            id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            `Unknown tool: ${name}`,
          );
        }
        if (tool.requiresApprovalPermission && !allowApprovals) {
          return jsonRpcOk(
            id,
            asTextResult(
              {
                code: "denied_scope",
                message: `Tool '${name}' requires approval permissions. Restart Relay with --mcp-allow-approvals (or RELAY_MCP_ALLOW_APPROVALS=1) to enable it.`,
              },
              true,
            ),
          );
        }
        const parsedArgs = tool.schema.safeParse(params.arguments ?? {});
        if (!parsedArgs.success) {
          return jsonRpcOk(
            id,
            asTextResult(
              {
                code: "invalid_input",
                message: z.prettifyError(parsedArgs.error),
              },
              true,
            ),
          );
        }
        try {
          const result = await tool.execute(parsedArgs.data, ctx);
          return jsonRpcOk(id, asTextResult(result));
        } catch (error) {
          if (error instanceof StoreError) {
            return jsonRpcOk(
              id,
              asTextResult({ code: error.code, message: error.message }, true),
            );
          }
          const message =
            error instanceof Error ? error.message : "Internal MCP tool error";
          return jsonRpcOk(
            id,
            asTextResult({ code: "internal_error", message }, true),
          );
        }
      }

      case "resources/list":
        return jsonRpcOk(id, { resources: MCP_RESOURCES });

      case "resources/read": {
        const uri = typeof params.uri === "string" ? params.uri : "";
        try {
          let data: unknown;
          if (uri === "relay://projects") {
            data = await invokeRoute(ctx.actor, "GET /projects", {});
          } else if (uri === "relay://summaries") {
            data = await invokeRoute(ctx.actor, "GET /summaries", {});
          } else if (uri === "relay://snapshot") {
            data = store.snapshot();
          } else {
            return jsonRpcErr(
              id,
              JSON_RPC_ERRORS.INVALID_PARAMS,
              `Unknown resource URI: ${uri}`,
            );
          }
          return jsonRpcOk(id, {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(data, null, 2),
              },
            ],
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Failed to read resource";
          return jsonRpcErr(id, JSON_RPC_ERRORS.INTERNAL_ERROR, message);
        }
      }

      default:
        return jsonRpcErr(
          id,
          JSON_RPC_ERRORS.METHOD_NOT_FOUND,
          `Method not found: ${req.method}`,
        );
    }
  }

  return {
    allowApprovals,
    listTools,
    handleMessage,
  };
}

export type McpHandler = ReturnType<typeof createMcpHandler>;
