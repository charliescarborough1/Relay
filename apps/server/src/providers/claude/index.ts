import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Adapter, Event } from "@relay/contracts";
import * as contracts from "@relay/contracts";
import type { z } from "zod";
import { fail } from "../../store/errors.ts";
import {
  createClaudeStdioTransport,
  type ClaudeStreamMessage,
  type ClaudeTransport,
} from "./transport.ts";

const execFileAsync = promisify(execFile);

type Attempt = z.infer<typeof contracts.attempt>;
type Availability = z.infer<typeof contracts.availability>;
type Decision = z.infer<typeof contracts.decision>;
type Usage = z.infer<typeof contracts.usage>;

export interface ClaudeAvailabilityResult {
  available: boolean;
  reason?: string;
  code?: "provider_unavailable" | "unauthenticated" | "unsupported";
}

export interface ClaudeProviderOptions {
  command?: string;
  resumeSupported?: boolean;
  checkAvailability?: () => Promise<ClaudeAvailabilityResult>;
  connectTransport?: (
    context: Attempt,
    options: { resumeSessionId?: string },
  ) => Promise<ClaudeTransport>;
  resolveCwd?: (context: Attempt) => string;
  now?: () => number;
}

interface SessionBinding {
  sessionId: string;
  projectId: string;
  roleId: string;
  roleVersionId: string;
  workspaceId: string | null;
}

interface PendingPermission {
  requestId: string;
  decisionId: string;
  toolName: string;
  input: unknown;
}

interface ClaudeAttemptRuntime {
  attempt: Attempt;
  sessionId: string | null;
  transport: ClaudeTransport;
  pendingPermissions: Map<string, PendingPermission>;
  usage: Usage;
  queue: Event[];
  waiters: Array<() => void>;
  initResolve: ((sessionId: string) => void) | null;
  initReject: ((error: Error) => void) | null;
  interrupted: boolean;
  done: boolean;
  error: Error | null;
}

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

function buildPrompt(context: Attempt): string {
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

export { createClaudeStdioTransport, type ClaudeTransport } from "./transport.ts";

/**
 * Managed Claude Code / Agent SDK stream-json adapter implementing
 * `@relay/contracts` `Adapter`. Kept strictly separate from interactive CLI
 * session registration in `apps/server/src/terminal`.
 */
export function createClaudeProvider(
  options: ClaudeProviderOptions = {},
): Adapter {
  const command = options.command ?? "claude";
  const resumeSupported = options.resumeSupported ?? true;
  const now = options.now ?? Date.now;
  const bindings = new Map<string, SessionBinding>();
  const runtimes = new Map<string, ClaudeAttemptRuntime>();
  let seq = 0;

  const capabilities = {
    approval: true,
    interrupt: true,
    resume: resumeSupported,
    steer: false,
    usage: true,
    interactive: false,
  } as const;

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

  const pushEvent = (runtime: ClaudeAttemptRuntime, item: Event) => {
    runtime.queue.push(item);
    while (runtime.waiters.length > 0) {
      runtime.waiters.shift()!();
    }
  };

  const finishRuntime = (runtime: ClaudeAttemptRuntime, error?: Error) => {
    if (runtime.done) return;
    if (error) runtime.error = error;
    runtime.done = true;
    if (runtime.initReject && error) {
      const reject = runtime.initReject;
      runtime.initResolve = null;
      runtime.initReject = null;
      reject(error);
    }
    while (runtime.waiters.length > 0) {
      runtime.waiters.shift()!();
    }
    runtime.transport.close();
  };

  const checkLocalAvailability = async (): Promise<ClaudeAvailabilityResult> => {
    if (options.checkAvailability) {
      return options.checkAvailability();
    }
    const exe = resolveExecutable(command);
    if (!exe) {
      return {
        available: false,
        code: "provider_unavailable",
        reason: "Claude Code CLI is not installed",
      };
    }
    if (process.env.ANTHROPIC_API_KEY?.trim()) {
      return { available: true };
    }
    try {
      await execFileAsync(exe, ["auth", "status"], {
        timeout: 4000,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? "",
        },
      });
      return { available: true };
    } catch {
      return {
        available: false,
        code: "unauthenticated",
        reason: "Claude authentication is missing or expired",
      };
    }
  };

  const requireAvailable = async () => {
    const status = await checkLocalAvailability();
    if (!status.available) {
      fail(
        status.code ?? "provider_unavailable",
        status.reason ?? "Claude provider is unavailable",
      );
    }
  };

  const openTransport = async (
    context: Attempt,
    resumeSessionId?: string,
  ): Promise<ClaudeTransport> => {
    if (options.connectTransport) {
      return options.connectTransport(context, {
        ...(resumeSessionId ? { resumeSessionId } : {}),
      });
    }
    const exe = resolveExecutable(command);
    if (!exe) {
      fail("provider_unavailable", "Claude Code CLI is not installed");
    }
    const cwd = options.resolveCwd ? options.resolveCwd(context) : process.cwd();
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--permission-prompt-tool",
      "stdio",
      "--verbose",
      ...(resumeSessionId ? ["--resume", resumeSessionId] : []),
    ];
    const child = spawn(exe, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return createClaudeStdioTransport(child);
  };

  const launchAttempt = async (
    context: Attempt,
    resumeSessionId?: string,
  ): Promise<string> => {
    const transport = await openTransport(context, resumeSessionId);

    let initResolve!: (sessionId: string) => void;
    let initReject!: (error: Error) => void;
    const initPromise = new Promise<string>((resolve, reject) => {
      initResolve = resolve;
      initReject = reject;
    });

    const runtime: ClaudeAttemptRuntime = {
      attempt: context,
      sessionId: resumeSessionId ?? null,
      transport,
      pendingPermissions: new Map(),
      usage: { tokens: null, cost: null },
      queue: [],
      waiters: [],
      initResolve,
      initReject,
      interrupted: false,
      done: false,
      error: null,
    };
    runtimes.set(context.id, runtime);

    transport.onMessage((raw: ClaudeStreamMessage) => {
      const msgType = asString(raw.type);

      if (msgType === "system" && asString(raw.subtype) === "init") {
        const sid =
          asString(raw.session_id) ??
          resumeSessionId ??
          `claude-sess-${randomUUID()}`;
        runtime.sessionId = sid;
        pushEvent(
          runtime,
          makeEvent(context, "attempt.changed", "Claude session initialized"),
        );
        if (runtime.initResolve) {
          const resolve = runtime.initResolve;
          runtime.initResolve = null;
          runtime.initReject = null;
          resolve(sid);
        }
        return;
      }

      if (msgType === "control_request") {
        const requestId = asString(raw.request_id) ?? randomUUID();
        const req = asRecord(raw.request);
        if (asString(req.subtype) === "can_use_tool") {
          const toolName = asString(req.tool_name) ?? "tool";
          const decisionId =
            asString(req.decision_id) ?? `dec-${context.id}-${requestId}`;
          const summary =
            asString(req.reason) ?? `Approve Claude tool '${toolName}'?`;
          runtime.pendingPermissions.set(decisionId, {
            requestId,
            decisionId,
            toolName,
            input: req.input ?? {},
          });
          pushEvent(
            runtime,
            makeEvent(context, "decision.requested", summary, { decisionId }),
          );
          return;
        }
      }

      if (msgType === "assistant") {
        const message = asRecord(raw.message);
        const content = Array.isArray(message.content) ? message.content : [];
        for (const block of content) {
          const item = asRecord(block);
          if (asString(item.type) === "text") {
            const text = asString(item.text);
            if (text) {
              pushEvent(runtime, makeEvent(context, "attempt.changed", text));
            }
          } else if (asString(item.type) === "tool_use") {
            const name = asString(item.name) ?? "tool";
            pushEvent(
              runtime,
              makeEvent(context, "attempt.changed", `Tool requested: ${name}`),
            );
          }
        }
        return;
      }

      if (msgType === "tool_result") {
        const toolName = asString(raw.tool_name) ?? "tool";
        pushEvent(
          runtime,
          makeEvent(context, "artifact.created", `Tool executed: ${toolName}`, {
            recordId: asString(raw.tool_use_id) ?? `art-${context.id}`,
          }),
        );
        return;
      }

      if (msgType === "result") {
        const subtype = asString(raw.subtype) ?? "success";
        const rawUsage = asRecord(raw.usage);
        const inputTokens =
          typeof rawUsage.input_tokens === "number" ? rawUsage.input_tokens : 0;
        const outputTokens =
          typeof rawUsage.output_tokens === "number"
            ? rawUsage.output_tokens
            : 0;
        const totalTokens =
          inputTokens + outputTokens > 0
            ? Math.trunc(inputTokens + outputTokens)
            : typeof rawUsage.total_tokens === "number"
              ? Math.trunc(rawUsage.total_tokens)
              : null;
        // Surface unknown cost honestly as null rather than guessing 0.
        const cost =
          typeof raw.total_cost_usd === "number" && raw.total_cost_usd >= 0
            ? raw.total_cost_usd
            : null;
        runtime.usage = { tokens: totalTokens, cost };

        const summary =
          asString(raw.result) ??
          (runtime.interrupted || subtype === "interrupted"
            ? "Claude turn interrupted"
            : subtype === "success"
              ? "Claude turn completed"
              : `Claude turn ended (${subtype})`);
        pushEvent(runtime, makeEvent(context, "attempt.changed", summary));
        finishRuntime(runtime);
      }
    });

    transport.onClose((reason) => {
      if (!runtime.done) {
        finishRuntime(
          runtime,
          new Error(reason ?? "Claude Code transport connection lost"),
        );
      }
    });

    transport.send({
      type: "user",
      message: { role: "user", content: buildPrompt(context) },
    });

    const sessionId = await initPromise;
    if (!resumeSessionId) {
      bindings.set(sessionId, {
        sessionId,
        projectId: context.roleVersion.projectId,
        roleId: context.roleVersion.id,
        roleVersionId: context.roleVersion.versionId,
        workspaceId: context.workspaceId,
      });
    }
    return sessionId;
  };

  return {
    async health(): Promise<Availability> {
      const status = await checkLocalAvailability();
      if (!status.available) {
        return {
          provider: "claude",
          available: false,
          reason: status.reason ?? "Claude provider is unavailable",
          capabilities,
        };
      }
      return {
        provider: "claude",
        available: true,
        capabilities,
      };
    },

    async start(context) {
      await requireAvailable();
      return launchAttempt(context);
    },

    async resume(context) {
      if (!resumeSupported) {
        fail("unsupported", "Claude Code session resume is unsupported");
      }
      if (!context.providerHandle) {
        fail("invalid_input", "Missing providerHandle to resume");
      }
      const binding = bindings.get(context.providerHandle);
      if (!binding) {
        fail("not_found", "Unknown Claude session handle");
      }
      if (
        binding.projectId !== context.roleVersion.projectId ||
        binding.roleId !== context.roleVersion.id ||
        binding.workspaceId !== context.workspaceId
      ) {
        fail(
          "denied_scope",
          "Cannot resume Claude session across project, role, or workspace boundaries",
        );
      }
      await requireAvailable();
      return launchAttempt(context, context.providerHandle);
    },

    async *events(context) {
      const runtime = runtimes.get(context.id);
      if (!runtime) {
        fail("not_found", `No active Claude attempt ${context.id}`);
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
        fail("not_found", `No active Claude attempt ${context.id}`);
      }
      if (grant.attemptId !== context.id || grant.response === null) {
        fail("invalid_input", "Decision does not match active attempt");
      }
      const pending =
        runtime.pendingPermissions.get(grant.id) ??
        runtime.pendingPermissions.values().next().value;
      if (!pending) {
        fail("stale_state", "No pending permission request for attempt");
      }
      runtime.pendingPermissions.delete(pending.decisionId);
      runtime.transport.send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: pending.requestId,
          response:
            grant.response === "grant"
              ? { behavior: "allow", updatedInput: pending.input }
              : { behavior: "deny", message: "Denied by Relay policy" },
        },
      });
      pushEvent(
        runtime,
        makeEvent(
          context,
          "decision.resolved",
          grant.response === "grant"
            ? `Permission granted for ${pending.toolName}`
            : `Permission denied for ${pending.toolName}`,
          { decisionId: pending.decisionId },
        ),
      );
    },

    async interrupt(context) {
      const runtime = runtimes.get(context.id);
      if (!runtime) {
        fail("not_found", `No active Claude attempt ${context.id}`);
      }
      runtime.interrupted = true;
      if (!runtime.done) {
        runtime.transport.send({
          type: "control_request",
          request_id: randomUUID(),
          request: { subtype: "interrupt" },
        });
        runtime.transport.interrupt?.();
      }
    },

    async steer() {
      fail(
        "unsupported",
        "Claude Code managed adapter does not support mid-turn steer",
      );
    },

    async usage(context) {
      const runtime = runtimes.get(context.id);
      return runtime?.usage ?? { tokens: null, cost: null };
    },
  };
}
