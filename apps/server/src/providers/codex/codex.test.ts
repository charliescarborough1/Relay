import * as contracts from "@relay/contracts";
import { describe, expect, test } from "vitest";
import type { z } from "zod";
import { createCodexProvider, type JsonRpcTransport } from "./index.ts";
import type { JsonRpcIncoming } from "./rpc.ts";

type Attempt = z.infer<typeof contracts.attempt>;
type Decision = z.infer<typeof contracts.decision>;

function makeAttempt(overrides: Partial<Attempt> = {}): Attempt {
  return contracts.attempt.parse({
    id: "codex-att-1",
    revision: 0,
    runId: "run-1",
    taskId: "task-1",
    execution: "managed",
    roleVersion: {
      id: "role-eng",
      revision: 0,
      projectId: "proj-1",
      versionId: "rv-1",
      name: "Engineer",
      provider: "codex",
      model: "gpt-5-codex",
      instructions: "Summarize repository",
      capabilities: {
        approval: true,
        interrupt: true,
        resume: true,
        steer: true,
        usage: true,
        interactive: false,
      },
      policy: [],
      limits: { seconds: 60, turns: 10 },
      execution: "managed",
    },
    providerHandle: null,
    state: "running",
    lease: null,
    heartbeat: null,
    workspaceId: "ws-1",
    usage: { tokens: null, cost: null },
    startedAt: "2026-12-14T00:00:00.000Z",
    endedAt: null,
    outcome: null,
    retryOf: null,
    ...overrides,
  });
}

function makeDecision(
  attemptId: string,
  response: "grant" | "deny",
  id: string,
): Decision {
  return contracts.decision.parse({
    id,
    revision: 1,
    projectId: "proj-1",
    attemptId,
    actionDigest: "digest-1",
    scope: ["workspace"],
    expiresAt: "2026-12-15T00:00:00.000Z",
    response,
    resolvingEvent: 1,
  });
}

function createMockTransport(
  onSend: (
    msg: Record<string, unknown>,
    emit: (incoming: JsonRpcIncoming) => void,
    close: (reason?: string) => void,
  ) => void,
): JsonRpcTransport {
  const messageListeners = new Set<(m: JsonRpcIncoming) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  let closed = false;

  const emit = (incoming: JsonRpcIncoming) => {
    if (closed) return;
    for (const listener of messageListeners) listener(incoming);
  };
  const close = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener(reason);
  };

  return {
    send(msg) {
      queueMicrotask(() => onSend(msg, emit, close));
    },
    onMessage(listener) {
      messageListeners.add(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
    },
    close() {
      close("Closed by client");
    },
  };
}

describe("runtime: codex app-server adapter (R-15)", () => {
  test("reports auth/availability failures and rejects unsupported versions", async () => {
    const unauth = createCodexProvider({
      checkAvailability: async () => ({
        available: false,
        code: "unauthenticated",
        reason: "Codex login required",
      }),
    });
    expect(await unauth.health()).toMatchObject({
      provider: "codex",
      available: false,
      reason: "Codex login required",
    });
    await expect(unauth.start(makeAttempt())).rejects.toMatchObject({
      code: "unauthenticated",
    });

    const badVersion = createCodexProvider({
      checkAvailability: async () => ({ available: true }),
      connectTransport: async () =>
        createMockTransport((msg, emit) => {
          if (msg.method === "initialize") {
            emit({ id: msg.id as number, result: { protocolVersion: "0.1.0" } });
          }
        }),
    });
    await expect(badVersion.start(makeAttempt())).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  test("starts thread, streams events, mediates approval, steers, reports usage, and interrupts", async () => {
    const sentMethods: string[] = [];
    const approvalDecisions: unknown[] = [];

    const provider = createCodexProvider({
      checkAvailability: async () => ({ available: true }),
      connectTransport: async () =>
        createMockTransport((msg, emit) => {
          if (typeof msg.method === "string") sentMethods.push(msg.method);
          if (msg.method === "initialize") {
            emit({ id: msg.id as number, result: { protocolVersion: "1.0.0" } });
            return;
          }
          if (msg.method === "thread/start") {
            emit({ id: msg.id as number, result: { thread: { id: "thr-1" } } });
            return;
          }
          if (msg.method === "turn/start") {
            emit({ id: msg.id as number, result: { turn: { id: "turn-1" } } });
            emit({ method: "turn/started", params: { turn: { id: "turn-1" } } });
            emit({
              method: "item/agentMessage/delta",
              params: { delta: "Inspecting workspace" },
            });
            emit({
              id: "srv-req-1",
              method: "item/commandExecution/requestApproval",
              params: { decisionId: "dec-codex-1", command: "git status" },
            });
            return;
          }
          if (msg.method === "turn/steer") {
            emit({ id: msg.id as number, result: {} });
            return;
          }
          if ("result" in msg && msg.id === "srv-req-1") {
            approvalDecisions.push(msg.result);
            emit({
              method: "item/completed",
              params: { item: { id: "fc-1", type: "fileChange", summary: "Updated foo.ts" } },
            });
            emit({
              method: "thread/tokenUsage/updated",
              params: { tokenUsage: { totalTokens: 450, cost: 0.01 } },
            });
            emit({
              method: "turn/completed",
              params: { turn: { id: "turn-1", status: "completed" } },
            });
          }
        }),
    });

    const attempt = makeAttempt();
    const handle = await provider.start(attempt);
    expect(handle).toBe("thr-1");

    const events: contracts.Event[] = [];
    for await (const ev of provider.events(attempt)) {
      events.push(ev);
      if (ev.type === "decision.requested") {
        await provider.steer(attempt, "Keep it concise");
        await provider.respond(
          attempt,
          makeDecision(attempt.id, "grant", ev.data.decisionId!),
        );
      }
    }

    expect(sentMethods).toContain("initialize");
    expect(sentMethods).toContain("initialized");
    expect(sentMethods).toContain("thread/start");
    expect(sentMethods).toContain("turn/start");
    expect(sentMethods).toContain("turn/steer");
    expect(approvalDecisions).toEqual([{ decision: "accept" }]);
    expect(events.some((e) => e.type === "artifact.created")).toBe(true);
    expect(events.some((e) => e.type === "decision.resolved")).toBe(true);
    expect(await provider.usage(attempt)).toEqual({ tokens: 450, cost: 0.01 });
  });

  test("resumes only matching project+role+workspace, handles interrupt, and surfaces lost connection", async () => {
    const provider = createCodexProvider({
      checkAvailability: async () => ({ available: true }),
      connectTransport: async (ctx) =>
        createMockTransport((msg, emit, close) => {
          if (msg.method === "initialize") {
            emit({ id: msg.id as number, result: { protocolVersion: "1.0.0" } });
          } else if (msg.method === "thread/start") {
            emit({ id: msg.id as number, result: { thread: { id: "thr-res" } } });
          } else if (msg.method === "thread/resume") {
            emit({ id: msg.id as number, result: { thread: { id: "thr-res" } } });
          } else if (msg.method === "turn/start") {
            emit({ id: msg.id as number, result: { turn: { id: "turn-r" } } });
            emit({ method: "turn/started", params: { turn: { id: "turn-r" } } });
            if (ctx.id === "att-lost") {
              close("Unexpected EOF");
            } else if (ctx.id === "att-1") {
              emit({
                method: "turn/completed",
                params: { turn: { id: "turn-r", status: "completed" } },
              });
            }
          } else if (msg.method === "turn/interrupt") {
            emit({ id: msg.id as number, result: {} });
            emit({
              method: "turn/completed",
              params: { turn: { id: "turn-r", status: "interrupted" } },
            });
          }
        }),
    });

    const base = makeAttempt({ id: "att-1" });
    const handle = await provider.start(base);
    for await (const _ of provider.events(base)) {
      // Drain first turn.
    }

    // Mismatched project or role must fail closed.
    await expect(
      provider.resume(
        makeAttempt({
          id: "att-bad-proj",
          providerHandle: handle,
          roleVersion: { ...base.roleVersion, projectId: "proj-other" },
        }),
      ),
    ).rejects.toMatchObject({ code: "denied_scope" });

    await expect(
      provider.resume(
        makeAttempt({
          id: "att-bad-role",
          providerHandle: handle,
          roleVersion: { ...base.roleVersion, id: "role-other" },
        }),
      ),
    ).rejects.toMatchObject({ code: "denied_scope" });

    // Matching project+role+workspace resumes and handles interrupt.
    const resumed = makeAttempt({ id: "att-2", providerHandle: handle });
    expect(await provider.resume(resumed)).toBe(handle);
    const resumedEvents: contracts.Event[] = [];
    for await (const ev of provider.events(resumed)) {
      resumedEvents.push(ev);
      if (resumedEvents.length === 1) {
        await provider.interrupt(resumed);
      }
    }
    expect(resumedEvents.at(-1)?.data.summary).toBe("Codex turn interrupted");

    // Lost connection surfaces provider_unavailable.
    const lost = makeAttempt({ id: "att-lost", providerHandle: handle });
    await provider.resume(lost);
    await expect(
      (async () => {
        for await (const _ of provider.events(lost)) {
          // Wait for error.
        }
      })(),
    ).rejects.toMatchObject({ code: "provider_unavailable" });
  });
});
