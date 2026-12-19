import { randomUUID } from "node:crypto";
import type { Adapter, Event } from "@relay/contracts";
import * as contracts from "@relay/contracts";
import type { z } from "zod";
import { fail } from "../../store/errors.ts";

type Attempt = z.infer<typeof contracts.attempt>;
type Availability = z.infer<typeof contracts.availability>;
type Decision = z.infer<typeof contracts.decision>;
type Usage = z.infer<typeof contracts.usage>;

export type FakeScenario =
  | "summary"
  | "edit_diff"
  | "approval"
  | "interrupt"
  | "lost_connection"
  | "unsupported_version"
  | "auth_failure";

export interface FakeProviderOptions {
  scenario?: FakeScenario;
  scenariosByTaskId?: Record<string, FakeScenario>;
  now?: () => number;
  tokens?: number | null;
  cost?: number | null;
}

interface ThreadBinding {
  handle: string;
  projectId: string;
  roleId: string;
  roleVersionId: string;
  workspaceId: string | null;
}

interface PendingApproval {
  decisionId: string;
  resolve: (decision: Decision) => void;
  reject: (err: Error) => void;
}

interface AttemptRuntime {
  attempt: Attempt;
  scenario: FakeScenario;
  interrupted: boolean;
  pendingApproval: PendingApproval | null;
  interruptWaiter: (() => void) | null;
  steers: string[];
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

/**
 * Deterministic offline fake provider implementing `@relay/contracts` `Adapter`
 * for unit, conformance, and CI testing with zero live provider spend.
 */
export function createFakeProvider(options: FakeProviderOptions = {}): Adapter {
  const now = options.now ?? Date.now;
  const bindings = new Map<string, ThreadBinding>();
  const runtimes = new Map<string, AttemptRuntime>();
  let seq = 0;

  const nextSeq = () => {
    seq += 1;
    return seq;
  };

  const scenarioFor = (context: Attempt): FakeScenario =>
    options.scenariosByTaskId?.[context.taskId] ??
    options.scenario ??
    "summary";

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

  const pushEvent = (runtime: AttemptRuntime, item: Event) => {
    runtime.queue.push(item);
    while (runtime.waiters.length > 0) {
      runtime.waiters.shift()!();
    }
  };

  const finishRuntime = (runtime: AttemptRuntime, error?: Error) => {
    if (error) runtime.error = error;
    runtime.done = true;
    while (runtime.waiters.length > 0) {
      runtime.waiters.shift()!();
    }
  };

  const checkAvailability = (): Availability => {
    if (options.scenario === "unsupported_version") {
      return {
        provider: "fake",
        available: false,
        reason: "Unsupported protocol version",
        capabilities: CAPABILITIES,
      };
    }
    if (options.scenario === "auth_failure") {
      return {
        provider: "fake",
        available: false,
        reason: "Authentication failed",
        capabilities: CAPABILITIES,
      };
    }
    return {
      provider: "fake",
      available: true,
      capabilities: CAPABILITIES,
    };
  };

  const runScenario = async (runtime: AttemptRuntime) => {
    const { attempt, scenario } = runtime;
    try {
      pushEvent(
        runtime,
        makeEvent(attempt, "attempt.changed", `Started fake run (${scenario})`),
      );

      if (scenario === "lost_connection") {
        finishRuntime(
          runtime,
          new Error("Connection to fake provider lost") as Error,
        );
        return;
      }

      if (scenario === "summary") {
        pushEvent(
          runtime,
          makeEvent(
            attempt,
            "attempt.changed",
            "Read-only summary: 2 files inspected, no changes made",
          ),
        );
        finishRuntime(runtime);
        return;
      }

      if (scenario === "edit_diff") {
        pushEvent(
          runtime,
          makeEvent(attempt, "artifact.created", "Generated patch diff", {
            recordId: `art-${attempt.id}`,
          }),
        );
        pushEvent(
          runtime,
          makeEvent(attempt, "attempt.changed", "Completed edit with diff"),
        );
        finishRuntime(runtime);
        return;
      }

      if (scenario === "approval") {
        const decisionId = `dec-${attempt.id}`;
        pushEvent(
          runtime,
          makeEvent(
            attempt,
            "decision.requested",
            "Approve fake workspace write?",
            { decisionId },
          ),
        );

        const decision = await new Promise<Decision>((resolve, reject) => {
          if (runtime.interrupted) {
            reject(new Error("Interrupted"));
            return;
          }
          runtime.pendingApproval = { decisionId, resolve, reject };
        });

        pushEvent(
          runtime,
          makeEvent(
            attempt,
            "decision.resolved",
            decision.response === "grant"
              ? "Approval granted"
              : "Approval denied",
            { decisionId },
          ),
        );

        if (decision.response === "grant") {
          pushEvent(
            runtime,
            makeEvent(attempt, "artifact.created", "Applied approved change", {
              recordId: `art-${attempt.id}`,
            }),
          );
          pushEvent(
            runtime,
            makeEvent(attempt, "attempt.changed", "Completed after approval"),
          );
        } else {
          pushEvent(
            runtime,
            makeEvent(
              attempt,
              "attempt.changed",
              "Stopped without executing denied action",
            ),
          );
        }
        finishRuntime(runtime);
        return;
      }

      if (scenario === "interrupt") {
        await new Promise<void>((resolve) => {
          if (runtime.interrupted) {
            resolve();
            return;
          }
          runtime.interruptWaiter = resolve;
        });
        pushEvent(
          runtime,
          makeEvent(attempt, "attempt.changed", "Turn interrupted"),
        );
        finishRuntime(runtime);
      }
    } catch (error) {
      if (runtime.interrupted) {
        pushEvent(
          runtime,
          makeEvent(attempt, "attempt.changed", "Turn interrupted"),
        );
        finishRuntime(runtime);
        return;
      }
      finishRuntime(
        runtime,
        error instanceof Error ? error : new Error("Fake run failed"),
      );
    }
  };

  const initRuntime = (context: Attempt) => {
    const scenario = scenarioFor(context);
    const runtime: AttemptRuntime = {
      attempt: context,
      scenario,
      interrupted: false,
      pendingApproval: null,
      interruptWaiter: null,
      steers: [],
      queue: [],
      waiters: [],
      done: false,
      error: null,
    };
    runtimes.set(context.id, runtime);
    void runScenario(runtime);
  };

  return {
    async health() {
      return checkAvailability();
    },

    async start(context) {
      const scenario = scenarioFor(context);
      if (scenario === "unsupported_version") {
        fail("unsupported", "Unsupported protocol version");
      }
      if (scenario === "auth_failure") {
        fail("unauthenticated", "Authentication failed");
      }
      const handle = `fake-thread-${randomUUID()}`;
      bindings.set(handle, {
        handle,
        projectId: context.roleVersion.projectId,
        roleId: context.roleVersion.id,
        roleVersionId: context.roleVersion.versionId,
        workspaceId: context.workspaceId,
      });
      initRuntime(context);
      return handle;
    },

    async resume(context) {
      const scenario = scenarioFor(context);
      if (scenario === "unsupported_version") {
        fail("unsupported", "Unsupported protocol version");
      }
      if (scenario === "auth_failure") {
        fail("unauthenticated", "Authentication failed");
      }
      if (!context.providerHandle) {
        fail("invalid_input", "Missing providerHandle to resume");
      }
      const binding = bindings.get(context.providerHandle);
      if (!binding) {
        fail("not_found", "Unknown provider thread handle");
      }
      if (
        binding.projectId !== context.roleVersion.projectId ||
        binding.roleId !== context.roleVersion.id ||
        binding.workspaceId !== context.workspaceId
      ) {
        fail(
          "denied_scope",
          "Cannot resume thread across project, role, or workspace boundaries",
        );
      }
      initRuntime(context);
      return context.providerHandle;
    },

    async *events(context) {
      const runtime = runtimes.get(context.id);
      if (!runtime) {
        fail("not_found", `No active fake attempt ${context.id}`);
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
        fail("not_found", `No active fake attempt ${context.id}`);
      }
      if (grant.attemptId !== context.id || grant.response === null) {
        fail("invalid_input", "Decision does not match active attempt");
      }
      if (!runtime.pendingApproval) {
        fail("stale_state", "No pending approval for attempt");
      }
      const pending = runtime.pendingApproval;
      runtime.pendingApproval = null;
      pending.resolve(grant);
    },

    async interrupt(context) {
      const runtime = runtimes.get(context.id);
      if (!runtime) {
        fail("not_found", `No active fake attempt ${context.id}`);
      }
      runtime.interrupted = true;
      if (runtime.pendingApproval) {
        const pending = runtime.pendingApproval;
        runtime.pendingApproval = null;
        pending.reject(new Error("Interrupted"));
      }
      if (runtime.interruptWaiter) {
        const wake = runtime.interruptWaiter;
        runtime.interruptWaiter = null;
        wake();
      }
    },

    async steer(context, text) {
      const runtime = runtimes.get(context.id);
      if (!runtime || runtime.done) {
        fail("stale_state", "Attempt is not running");
      }
      runtime.steers.push(text);
      pushEvent(
        runtime,
        makeEvent(context, "attempt.changed", `Steered: ${text}`),
      );
    },

    async usage(context) {
      const runtime = runtimes.get(context.id);
      if (!runtime) {
        return { tokens: null, cost: null };
      }
      return {
        tokens: options.tokens === undefined ? 120 : options.tokens,
        cost: options.cost === undefined ? 0 : options.cost,
      };
    },
  };
}
