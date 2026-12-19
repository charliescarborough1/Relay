import { event, type Adapter, type Event } from "@relay/contracts";
import type { z } from "zod";
import type { attempt, availability, decision, usage } from "@relay/contracts";

type Attempt = z.infer<typeof attempt>;
type Availability = z.infer<typeof availability>;
type Decision = z.infer<typeof decision>;
type Usage = z.infer<typeof usage>;

export type FakeFailureMode =
  | "unavailable"
  | "start_fails"
  | "stream_fails"
  | "respond_fails"
  | "timeout_unknown";

export interface FailingFakeAgentOptions {
  mode: FakeFailureMode;
  provider?: string;
  startSeq?: number;
}

/**
 * Deterministic offline Adapter implementation that simulates provider failures
 * without starting any real model or touching real directories.
 */
export function createFailingFakeAgent(
  options: FailingFakeAgentOptions,
): Adapter & { calls: string[] } {
  const provider = options.provider ?? "fake-failing";
  const calls: string[] = [];
  let seq = options.startSeq ?? 1;

  const baseCaps = {
    approval: true,
    interrupt: true,
    resume: false,
    steer: false,
    usage: false,
    interactive: false,
  };

  return {
    calls,

    async health(): Promise<Availability> {
      calls.push("health");
      if (options.mode === "unavailable") {
        return {
          provider,
          available: false,
          reason: "Simulated offline provider outage",
          capabilities: baseCaps,
        };
      }
      return {
        provider,
        available: true,
        capabilities: baseCaps,
      };
    },

    async start(context: Attempt): Promise<string> {
      calls.push(`start:${context.id}`);
      if (options.mode === "unavailable") {
        throw Object.assign(new Error("Provider unavailable"), {
          code: "provider_unavailable",
        });
      }
      if (options.mode === "start_fails") {
        throw new Error(`Simulated start failure for attempt ${context.id}`);
      }
      return `fake-handle-${context.id}`;
    },

    async *events(context: Attempt): AsyncIterable<Event> {
      calls.push(`events:${context.id}`);
      yield event.parse({
        v: 1,
        seq: seq++,
        type: "attempt.changed",
        projectId: context.roleVersion.projectId,
        taskId: context.taskId,
        attemptId: context.id,
        at: "2026-12-14T00:00:01Z",
        data: { summary: "Fake attempt started" },
      });

      if (options.mode === "stream_fails") {
        throw new Error(`Simulated mid-stream failure for attempt ${context.id}`);
      }

      if (options.mode === "timeout_unknown") {
        yield event.parse({
          v: 1,
          seq: seq++,
          type: "attempt.changed",
          projectId: context.roleVersion.projectId,
          taskId: context.taskId,
          attemptId: context.id,
          at: "2026-12-14T00:00:02Z",
          data: { summary: "Provider connection lost; outcome unknown" },
        });
        throw new Error("Simulated timeout with unknown outcome");
      }
    },

    async respond(context: Attempt, grant: Decision): Promise<void> {
      calls.push(`respond:${context.id}:${grant.id}`);
      if (options.mode === "respond_fails") {
        throw new Error(`Simulated approval delivery failure for ${grant.id}`);
      }
    },

    async interrupt(context: Attempt): Promise<void> {
      calls.push(`interrupt:${context.id}`);
    },

    async resume(context: Attempt): Promise<string> {
      calls.push(`resume:${context.id}`);
      throw Object.assign(new Error("Resume unsupported on failing fake agent"), {
        code: "unsupported",
      });
    },

    async steer(context: Attempt, text: string): Promise<void> {
      calls.push(`steer:${context.id}:${text}`);
      throw Object.assign(new Error("Steer unsupported on failing fake agent"), {
        code: "unsupported",
      });
    },

    async usage(context: Attempt): Promise<Usage> {
      calls.push(`usage:${context.id}`);
      return { tokens: null, cost: null };
    },
  };
}
