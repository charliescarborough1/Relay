import { execFile, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Adapter, Event } from "@relay/contracts";
import * as contracts from "@relay/contracts";
import type { z } from "zod";
import { fail } from "../../store/errors.ts";
import {
  CodexRpcClient,
  createStdioRpcTransport,
  type JsonRpcTransport,
} from "./rpc.ts";

const execFileAsync = promisify(execFile);

type Attempt = z.infer<typeof contracts.attempt>;
type Availability = z.infer<typeof contracts.availability>;
type Decision = z.infer<typeof contracts.decision>;
type Usage = z.infer<typeof contracts.usage>;

export interface CodexAvailabilityResult {
  available: boolean;
  reason?: string;
  code?: "provider_unavailable" | "unauthenticated" | "unsupported";
}

export interface CodexProviderOptions {
  command?: string;
  checkAvailability?: () => Promise<CodexAvailabilityResult>;
  connectTransport?: (context: Attempt) => Promise<JsonRpcTransport>;
  resolveCwd?: (context: Attempt) => string;
  isVersionSupported?: (version: string) => boolean;
  now?: () => number;
}

interface ThreadBinding {
  threadId: string;
  projectId: string;
  roleId: string;
  roleVersionId: string;
  workspaceId: string | null;
}

interface PendingApproval {
  rpcId: string | number;
  decisionId: string;
  summary: string;
}

interface CodexAttemptRuntime {
  attempt: Attempt;
  threadId: string;
  turnId: string | null;
  rpc: CodexRpcClient;
  pendingApprovals: Map<string, PendingApproval>;
  usage: Usage;
  queue: Event[];
  waiters: Array<() => void>;
  done: boolean;
  error: Error | null;
}

const CAPABILITIES = {
  approval: true,
  interrupt: true,
  resume: true,
  steer: true,
  usage: true,
  interactive: false,
} as const;

function resolveExecutable(command: string): string | null {
  if (isAbsolute(command)) {
    try {
      const stat = statSync(command);
      if (!stat.isFile()) return null;
      accessSync(command, constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const pathDirs = (process.env.PATH ?? "/usr/bin:/bin")
    .split(delimiter)
    .filter(Boolean);
  for (const dir of [...new Set([...pathDirs, "/opt/homebrew/bin", "/usr/local/bin"])]) {
    const candidate = join(dir, command);
    try {
      const stat = statSync(candidate);
      if (!stat.isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function defaultVersionSupported(version: string): boolean {
  const trimmed = version.trim();
  if (!trimmed) return false;
  const major = Number(trimmed.replace(/^v/i, "").split(".")[0]);
  return Number.isSafeInteger(major) && major >= 1;
}

function buildTurnPrompt(context: Attempt): string {
  const parts = [
    `Task ID: ${context.taskId}`,
    `Role: ${context.roleVersion.name}`,
  ];
  if (context.roleVersion.instructions.trim()) {
    parts.push(`Instructions:\n${context.roleVersion.instructions.trim()}`);
  }
  return parts.join("\n\n");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export { createStdioRpcTransport, type JsonRpcTransport } from "./rpc.ts";

/**
 * Managed Codex app-server adapter over stdio JSON-RPC implementing
 * `@relay/contracts` `Adapter` with injectable transport/availability seams.
 */
export function createCodexProvider(options: CodexProviderOptions = {}): Adapter {
  const command = options.command ?? "codex";
  const now = options.now ?? Date.now;
  const isVersionSupported = options.isVersionSupported ?? defaultVersionSupported;
  const bindings = new Map<string, ThreadBinding>();
  const runtimes = new Map<string, CodexAttemptRuntime>();
  let seq = 0;

  const nextSeq = () => {
    seq += 1;
    return seq;
  };

  const makeEvent = (
    context: Attempt,
    type: Event["type"],
    summary: string,
    extra: { decisionId?: string; recordId?: string } = {},
  ): Event =>
    contracts.event.parse({
      v: 1,
      seq: nextSeq(),
      type,
      projectId: context.roleVersion.projectId,
      taskId: context.taskId,
      attemptId: context.id,
      at: new Date(now()).toISOString(),
      data: {
        summary,
        ...extra,
      },
    });

  const pushEvent = (runtime: CodexAttemptRuntime, item: Event) => {
    runtime.queue.push(item);
    while (runtime.waiters.length > 0) {
      runtime.waiters.shift()!();
    }
  };

  const finishRuntime = (runtime: CodexAttemptRuntime, error?: Error) => {
    if (runtime.done) return;
    if (error) runtime.error = error;
    runtime.done = true;
    while (runtime.waiters.length > 0) {
      runtime.waiters.shift()!();
    }
    runtime.rpc.close();
  };

  const checkLocalAvailability = async (): Promise<CodexAvailabilityResult> => {
    if (options.checkAvailability) {
      return options.checkAvailability();
    }
    const exe = resolveExecutable(command);
    if (!exe) {
      return {
        available: false,
        code: "provider_unavailable",
        reason: "Codex CLI is not installed",
      };
    }
    try {
      await execFileAsync(exe, ["login", "status"], {
        timeout: 4000,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? "",
          OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? "",
        },
      });
      return { available: true };
    } catch {
      if (process.env.OPENAI_API_KEY?.trim()) {
        return { available: true };
      }
      return {
        available: false,
        code: "unauthenticated",
        reason: "Codex authentication is missing or expired",
      };
    }
  };

  const requireAvailable = async () => {
    const status = await checkLocalAvailability();
    if (!status.available) {
      fail(
        status.code ?? "provider_unavailable",
        status.reason ?? "Codex provider is unavailable",
      );
    }
  };

  const openTransport = async (context: Attempt): Promise<JsonRpcTransport> => {
    if (options.connectTransport) {
      return options.connectTransport(context);
    }
    const exe = resolveExecutable(command);
    if (!exe) {
      fail("provider_unavailable", "Codex CLI is not installed");
    }
    const cwd = options.resolveCwd ? options.resolveCwd(context) : process.cwd();
    const child = spawn(exe, ["app-server"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return createStdioRpcTransport(child);
  };

  const connectAndInitialize = async (context: Attempt) => {
    const transport = await openTransport(context);
    let runtimeRef: CodexAttemptRuntime | null = null;

    const rpc = new CodexRpcClient({
      transport,
      onNotification(method, rawParams) {
        const runtime = runtimeRef;
        if (!runtime) return;
        const params = asRecord(rawParams);

        if (method === "turn/started") {
          const turn = asRecord(params.turn);
          runtime.turnId = asString(turn.id) ?? asString(params.turnId) ?? runtime.turnId;
          pushEvent(runtime, makeEvent(context, "attempt.changed", "Codex turn started"));
          return;
        }

        if (method === "item/agentMessage/delta") {
          const delta = asString(params.delta);
          if (delta) {
            pushEvent(runtime, makeEvent(context, "attempt.changed", delta));
          }
          return;
        }

        if (method === "item/completed") {
          const item = asRecord(params.item);
          const itemType = asString(item.type) ?? "item";
          const text = asString(item.text) ?? asString(item.summary);
          if (itemType === "fileChange") {
            pushEvent(
              runtime,
              makeEvent(context, "artifact.created", text ?? "Codex file change completed", {
                recordId: asString(item.id) ?? `art-${context.id}`,
              }),
            );
          } else {
            pushEvent(
              runtime,
              makeEvent(context, "attempt.changed", text ?? `Codex ${itemType} completed`),
            );
          }
          return;
        }

        if (method === "thread/tokenUsage/updated") {
          const tokenUsage = asRecord(params.tokenUsage ?? params.usage ?? params);
          const total = tokenUsage.totalTokens ?? tokenUsage.total;
          const cost = tokenUsage.cost;
          runtime.usage = {
            tokens: typeof total === "number" && total >= 0 ? Math.trunc(total) : runtime.usage.tokens,
            cost: typeof cost === "number" && cost >= 0 ? cost : runtime.usage.cost,
          };
          return;
        }

        if (method === "turn/completed") {
          const turn = asRecord(params.turn);
          const status = asString(turn.status) ?? "completed";
          const summary =
            asString(params.summary) ??
            (status === "interrupted"
              ? "Codex turn interrupted"
              : status === "failed"
                ? "Codex turn failed"
                : "Codex turn completed");
          pushEvent(runtime, makeEvent(context, "attempt.changed", summary));
          finishRuntime(runtime);
        }
      },

      onRequest(rpcId, method, rawParams) {
        const runtime = runtimeRef;
        if (!runtime) return;
        const params = asRecord(rawParams);
        if (
          method === "item/commandExecution/requestApproval" ||
          method === "item/fileChange/requestApproval"
        ) {
          const decisionId =
            asString(params.decisionId) ??
            asString(params.itemId) ??
            `dec-${context.id}-${String(rpcId)}`;
          const summary =
            asString(params.reason) ??
            asString(params.command) ??
            (method.includes("fileChange")
              ? "Approve Codex file change?"
              : "Approve Codex command execution?");
          runtime.pendingApprovals.set(decisionId, {
            rpcId,
            decisionId,
            summary,
          });
          pushEvent(
            runtime,
            makeEvent(context, "decision.requested", summary, { decisionId }),
          );
          return;
        }
        rpc.respond(rpcId, {});
      },

      onDisconnect(reason) {
        const runtime = runtimeRef;
        if (!runtime || runtime.done) return;
        finishRuntime(
          runtime,
          new Error(reason ?? "Codex app-server connection lost"),
        );
      },
    });

    const initRaw = await rpc.request("initialize", {
      clientInfo: { name: "relay", version: "0.1.0" },
      capabilities: { experimentalApi: false },
    });
    const initResult = asRecord(initRaw);
    const version =
      asString(initResult.protocolVersion) ??
      asString(initResult.version) ??
      "";
    if (!isVersionSupported(version)) {
      rpc.close();
      fail(
        "unsupported",
        `Unsupported Codex app-server version: ${version || "unknown"}`,
      );
    }
    rpc.notify("initialized", {});

    return {
      rpc,
      bindRuntime(runtime: CodexAttemptRuntime) {
        runtimeRef = runtime;
      },
    };
  };

  const startTurn = async (
    context: Attempt,
    rpc: CodexRpcClient,
    threadId: string,
    bindRuntime: (runtime: CodexAttemptRuntime) => void,
  ) => {
    const runtime: CodexAttemptRuntime = {
      attempt: context,
      threadId,
      turnId: null,
      rpc,
      pendingApprovals: new Map(),
      usage: { tokens: null, cost: null },
      queue: [],
      waiters: [],
      done: false,
      error: null,
    };
    bindRuntime(runtime);
    runtimes.set(context.id, runtime);

    const turnRaw = await rpc.request("turn/start", {
      threadId,
      input: [{ type: "text", text: buildTurnPrompt(context) }],
    });
    const turnResult = asRecord(turnRaw);
    const turn = asRecord(turnResult.turn);
    runtime.turnId =
      asString(turn.id) ?? asString(turnResult.turnId) ?? runtime.turnId;
  };

  return {
    async health(): Promise<Availability> {
      const status = await checkLocalAvailability();
      if (!status.available) {
        return {
          provider: "codex",
          available: false,
          reason: status.reason ?? "Codex provider is unavailable",
          capabilities: CAPABILITIES,
        };
      }
      return {
        provider: "codex",
        available: true,
        capabilities: CAPABILITIES,
      };
    },

    async start(context) {
      await requireAvailable();
      const { rpc, bindRuntime } = await connectAndInitialize(context);
      try {
        const cwd = options.resolveCwd ? options.resolveCwd(context) : undefined;
        const threadRaw = await rpc.request("thread/start", {
          ...(cwd ? { cwd } : {}),
          model: context.roleVersion.model,
          instructions: context.roleVersion.instructions,
          approvalPolicy: "on-request",
        });
        const threadResult = asRecord(threadRaw);
        const thread = asRecord(threadResult.thread);
        const threadId =
          asString(thread.id) ??
          asString(threadResult.threadId) ??
          fail("internal_error", "Codex thread/start returned no thread ID");

        bindings.set(threadId, {
          threadId,
          projectId: context.roleVersion.projectId,
          roleId: context.roleVersion.id,
          roleVersionId: context.roleVersion.versionId,
          workspaceId: context.workspaceId,
        });

        await startTurn(context, rpc, threadId, bindRuntime);
        return threadId;
      } catch (error) {
        rpc.close();
        throw error;
      }
    },

    async resume(context) {
      if (!context.providerHandle) {
        fail("invalid_input", "Missing providerHandle to resume");
      }
      const binding = bindings.get(context.providerHandle);
      if (!binding) {
        fail("not_found", "Unknown Codex thread handle");
      }
      if (
        binding.projectId !== context.roleVersion.projectId ||
        binding.roleId !== context.roleVersion.id ||
        binding.workspaceId !== context.workspaceId
      ) {
        fail(
          "denied_scope",
          "Cannot resume Codex thread across project, role, or workspace boundaries",
        );
      }

      await requireAvailable();
      const { rpc, bindRuntime } = await connectAndInitialize(context);
      try {
        await rpc.request("thread/resume", {
          threadId: context.providerHandle,
        });
        await startTurn(context, rpc, context.providerHandle, bindRuntime);
        return context.providerHandle;
      } catch (error) {
        rpc.close();
        throw error;
      }
    },

    async *events(context) {
      const runtime = runtimes.get(context.id);
      if (!runtime) {
        fail("not_found", `No active Codex attempt ${context.id}`);
      }
      while (true) {
        if (runtime.queue.length > 0) {
          yield runtime.queue.shift()!;
          continue;
        }
        if (runtime.error) {
          fail("provider_unavailable", runtime.error.message);
        }
        if (runtime.done) {
          return;
        }
        await new Promise<void>((resolve) => {
          runtime.waiters.push(resolve);
        });
      }
    },

    async respond(context, grant) {
      const runtime = runtimes.get(context.id);
      if (!runtime) {
        fail("not_found", `No active Codex attempt ${context.id}`);
      }
      if (grant.attemptId !== context.id || grant.response === null) {
        fail("invalid_input", "Decision does not match active attempt");
      }
      const pending =
        runtime.pendingApprovals.get(grant.id) ??
        runtime.pendingApprovals.values().next().value;
      if (!pending) {
        fail("stale_state", "No pending approval for attempt");
      }
      runtime.pendingApprovals.delete(pending.decisionId);
      runtime.rpc.respond(pending.rpcId, {
        decision: grant.response === "grant" ? "accept" : "decline",
      });
      pushEvent(
        runtime,
        makeEvent(
          context,
          "decision.resolved",
          grant.response === "grant"
            ? "Approval granted"
            : "Approval denied",
          { decisionId: pending.decisionId },
        ),
      );
    },

    async interrupt(context) {
      const runtime = runtimes.get(context.id);
      if (!runtime) {
        fail("not_found", `No active Codex attempt ${context.id}`);
      }
      await runtime.rpc.request("turn/interrupt", {
        threadId: runtime.threadId,
        ...(runtime.turnId ? { turnId: runtime.turnId } : {}),
      });
    },

    async steer(context, text) {
      const runtime = runtimes.get(context.id);
      if (!runtime || runtime.done) {
        fail("stale_state", "Attempt is not running");
      }
      await runtime.rpc.request("turn/steer", {
        threadId: runtime.threadId,
        ...(runtime.turnId ? { turnId: runtime.turnId } : {}),
        input: [{ type: "text", text }],
      });
    },

    async usage(context) {
      const runtime = runtimes.get(context.id);
      return runtime?.usage ?? { tokens: null, cost: null };
    },
  };
}
