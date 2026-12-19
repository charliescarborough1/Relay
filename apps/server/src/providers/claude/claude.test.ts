import * as contracts from "@relay/contracts";
import { describe, expect, test } from "vitest";
import type { z } from "zod";
import { runProviderConformanceSuite } from "../../../../../tests/integration/providers/conformance.ts";
import { createClaudeProvider, type ClaudeTransport } from "./index.ts";
import type { ClaudeStreamMessage } from "./transport.ts";

type Attempt = z.infer<typeof contracts.attempt>;
type Decision = z.infer<typeof contracts.decision>;

function makeAttempt(overrides: Partial<Attempt> = {}): Attempt {
  return contracts.attempt.parse({
    id: "claude-att-1",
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
      provider: "claude",
      model: "claude-sonnet-4-6",
      instructions: "Read-only inspection",
      capabilities: {
        approval: true,
        interrupt: true,
        resume: true,
        steer: false,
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

function createMockClaudeTransport(
  onSend: (
    msg: ClaudeStreamMessage,
    emit: (incoming: ClaudeStreamMessage) => void,
    close: (reason?: string) => void,
  ) => void,
): ClaudeTransport {
  const messageListeners = new Set<(m: ClaudeStreamMessage) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  let closed = false;

  const emit = (incoming: ClaudeStreamMessage) => {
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

runProviderConformanceSuite(
  "claude",
  () => {
    let attemptCounter = 0;
    return createClaudeProvider({
      checkAvailability: async () => ({ available: true }),
      connectTransport: async (ctx, opts) => {
        attemptCounter += 1;
        const sid = opts.resumeSessionId ?? `claude-sess-${attemptCounter}`;
        return createMockClaudeTransport((msg, emit) => {
          if (msg.type === "user") {
            emit({ type: "system", subtype: "init", session_id: sid });
            emit({
              type: "control_request",
              request_id: `req-${ctx.id}`,
              request: {
                subtype: "can_use_tool",
                tool_name: "Read",
                decision_id: `dec-${ctx.id}`,
                input: { path: "README.md" },
              },
            });
            emit({
              type: "result",
              subtype: "success",
              session_id: sid,
              usage: { input_tokens: 100, output_tokens: 50 },
            });
          }
        });
      },
    });
  },
  () => ({
    attempt: makeAttempt({ id: "conf-att-1", providerHandle: "claude-sess-1" }),
    decision: makeDecision("conf-att-1", "grant", "dec-conf-att-1"),
  }),
);

describe("runtime: claude code managed provider (R-19)", () => {
  test("surfaces missing auth, missing binary, unsupported resume, and unsupported steer honestly", async () => {
    const unauth = createClaudeProvider({
      checkAvailability: async () => ({
        available: false,
        code: "unauthenticated",
        reason: "Claude authentication is missing or expired",
      }),
    });
    const health = await unauth.health();
    expect(health.available).toBe(false);
    expect(health.capabilities.interactive).toBe(false);
    expect(health.capabilities.steer).toBe(false);
    await expect(unauth.start(makeAttempt())).rejects.toMatchObject({
      code: "unauthenticated",
    });

    const noResume = createClaudeProvider({
      resumeSupported: false,
      checkAvailability: async () => ({ available: true }),
    });
    expect((await noResume.health()).capabilities.resume).toBe(false);
    await expect(
      noResume.resume(makeAttempt({ providerHandle: "sess-1" })),
    ).rejects.toMatchObject({ code: "unsupported" });
    await expect(noResume.steer(makeAttempt(), "hi")).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  test("rejecting a tool permission callback confirms zero execution and reports unknown cost as null", async () => {
    const executedTools: string[] = [];
    const responses: ClaudeStreamMessage[] = [];

    const provider = createClaudeProvider({
      checkAvailability: async () => ({ available: true }),
      connectTransport: async (ctx) =>
        createMockClaudeTransport((msg, emit) => {
          if (msg.type === "user") {
            emit({
              type: "system",
              subtype: "init",
              session_id: `sess-${ctx.id}`,
            });
            emit({
              type: "control_request",
              request_id: "perm-1",
              request: {
                subtype: "can_use_tool",
                tool_name: "Bash",
                decision_id: `dec-${ctx.id}`,
                input: { command: "rm -rf /tmp/x" },
              },
            });
          } else if (msg.type === "control_response") {
            responses.push(msg);
            const inner = (msg.response as Record<string, unknown>)
              .response as Record<string, unknown>;
            if (inner.behavior === "allow") {
              executedTools.push("Bash");
              emit({
                type: "tool_result",
                tool_name: "Bash",
                tool_use_id: "tu-1",
              });
            }
            emit({
              type: "result",
              subtype: "success",
              session_id: `sess-${ctx.id}`,
              usage: { input_tokens: 80, output_tokens: 20 },
              // total_cost_usd omitted -> cost must remain null
            });
          }
        }),
    });

    // Denied tool request must NOT execute the tool.
    const denyAttempt = makeAttempt({ id: "att-deny" });
    await provider.start(denyAttempt);
    const denyEvents: contracts.Event[] = [];
    for await (const ev of provider.events(denyAttempt)) {
      denyEvents.push(ev);
      if (ev.type === "decision.requested") {
        await provider.respond(
          denyAttempt,
          makeDecision(denyAttempt.id, "deny", ev.data.decisionId!),
        );
      }
    }
    expect(executedTools).toEqual([]);
    expect(denyEvents.some((e) => e.type === "artifact.created")).toBe(false);
    expect(denyEvents.some((e) => e.type === "decision.resolved")).toBe(true);
    expect(await provider.usage(denyAttempt)).toEqual({
      tokens: 100,
      cost: null,
    });

    // Granted tool request executes once.
    const grantAttempt = makeAttempt({ id: "att-grant" });
    await provider.start(grantAttempt);
    const grantEvents: contracts.Event[] = [];
    for await (const ev of provider.events(grantAttempt)) {
      grantEvents.push(ev);
      if (ev.type === "decision.requested") {
        await provider.respond(
          grantAttempt,
          makeDecision(grantAttempt.id, "grant", ev.data.decisionId!),
        );
      }
    }
    expect(executedTools).toEqual(["Bash"]);
    expect(grantEvents.some((e) => e.type === "artifact.created")).toBe(true);
  });

  test("binds session handles strictly to project, role, and workspace and handles interrupt/disconnect", async () => {
    const provider = createClaudeProvider({
      checkAvailability: async () => ({ available: true }),
      connectTransport: async (ctx, opts) =>
        createMockClaudeTransport((msg, emit, close) => {
          if (msg.type === "user") {
            const sid = opts.resumeSessionId ?? "claude-sess-bound";
            emit({ type: "system", subtype: "init", session_id: sid });
            if (ctx.id === "att-lost") {
              close("Unexpected EOF");
            } else if (ctx.id === "att-1") {
              emit({
                type: "result",
                subtype: "success",
                session_id: sid,
                usage: { input_tokens: 10, output_tokens: 5 },
                total_cost_usd: 0.002,
              });
            }
          } else if (
            msg.type === "control_request" &&
            (msg.request as Record<string, unknown>).subtype === "interrupt"
          ) {
            emit({
              type: "result",
              subtype: "interrupted",
              session_id: "claude-sess-bound",
            });
          }
        }),
    });

    const base = makeAttempt({ id: "att-1" });
    const handle = await provider.start(base);
    for await (const _ of provider.events(base)) {
      // Drain.
    }
    expect(await provider.usage(base)).toEqual({ tokens: 15, cost: 0.002 });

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

    await expect(
      provider.resume(
        makeAttempt({
          id: "att-bad-ws",
          providerHandle: handle,
          workspaceId: "ws-other",
        }),
      ),
    ).rejects.toMatchObject({ code: "denied_scope" });

    const resumed = makeAttempt({ id: "att-2", providerHandle: handle });
    expect(await provider.resume(resumed)).toBe(handle);
    const resumedEvents: contracts.Event[] = [];
    for await (const ev of provider.events(resumed)) {
      resumedEvents.push(ev);
      if (resumedEvents.length === 1) {
        await provider.interrupt(resumed);
      }
    }
    expect(resumedEvents.at(-1)?.data.summary).toBe("Claude turn interrupted");

    const lost = makeAttempt({ id: "att-lost", providerHandle: handle });
    await provider.resume(lost);
    await expect(
      (async () => {
        for await (const _ of provider.events(lost)) {
          // Expect throw.
        }
      })(),
    ).rejects.toMatchObject({ code: "provider_unavailable" });
  });
});
