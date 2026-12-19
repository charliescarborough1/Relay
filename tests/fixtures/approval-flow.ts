import {
  event,
  failure,
  resolveDecision,
  type Event,
  type Snapshot,
} from "@relay/contracts";
import { fakeTransport } from "@relay/client";
import { createExampleProjectsSnapshot } from "./examples.ts";

export interface QueuedDelayedEvent {
  readonly payload: Omit<Event, "v" | "seq" | "at"> & { at?: string };
  readonly delayMs: number;
}

/**
 * Stateful offline mock approval harness built on fakeTransport.
 * Allocates event sequence numbers at publication time so delayed events,
 * immediate resolutions, and idempotent retries stay ordered and consistent
 * with GET /snapshot.
 */
export function createMockApprovalHarness(
  seed: Snapshot = createExampleProjectsSnapshot(),
) {
  const state: Snapshot = structuredClone(seed);
  let nextSeq = state.cursor + 1;
  const pendingDelayed: QueuedDelayedEvent[] = [];
  const resolvedByRequestId = new Map<string, Snapshot["decisions"][number]>();

  function publishNext(
    partial: Omit<Event, "v" | "seq" | "at"> & { at?: string },
  ): Event {
    const seq = nextSeq;
    const ev = event.parse({
      v: 1,
      seq,
      at: partial.at ?? "2026-12-14T00:05:00Z",
      ...partial,
    });
    client.publish(ev);
    nextSeq = seq + 1;
    state.cursor = seq;
    return ev;
  }

  function fail(
    code: Parameters<typeof failure.parse>[0],
    message: string,
  ): never {
    throw Object.assign(new Error(message), failure.parse({ code, message }));
  }

  const client = fakeTransport(state, {
    "GET /snapshot": () => structuredClone(state),
    "GET /projects": () => structuredClone(state.projects),
    "POST /decisions/{id}/resolve": (input) => {
      const prior = resolvedByRequestId.get(input.requestId);
      if (prior && prior.id === input.id) {
        return structuredClone(prior);
      }

      const idx = state.decisions.findIndex((d) => d.id === input.id);
      if (idx === -1) fail("not_found", `Unknown decision ${input.id}`);
      const current = state.decisions[idx]!;
      const resolvingSeq = nextSeq;
      let updated;
      try {
        updated = resolveDecision(
          current,
          input,
          resolvingSeq,
          Date.parse("2026-12-14T00:05:00Z"),
        );
      } catch {
        fail("stale_state", `Cannot resolve decision ${input.id}`);
      }

      publishNext({
        type: "decision.resolved",
        projectId: updated.projectId,
        attemptId: updated.attemptId,
        data: {
          decisionId: updated.id,
          summary: `Decision ${updated.id} resolved: ${updated.response}`,
        },
      });

      state.decisions[idx] = updated;
      resolvedByRequestId.set(input.requestId, updated);
      return structuredClone(updated);
    },
  });

  return {
    client,
    state,

    /** Queue a decision.requested event for delayed delivery (seq assigned on publish). */
    queueDelayedDecision(opts: {
      projectId: string;
      taskId: string;
      attemptId: string;
      decisionId: string;
      summary: string;
      delayMs?: number;
    }): void {
      pendingDelayed.push({
        payload: {
          type: "decision.requested",
          projectId: opts.projectId,
          taskId: opts.taskId,
          attemptId: opts.attemptId,
          data: {
            decisionId: opts.decisionId,
            summary: opts.summary,
          },
        },
        delayMs: opts.delayMs ?? 25,
      });
    },

    /** Flush queued delayed events in order, optionally awaiting their delays. */
    async flushDelayed(awaitDelay = false): Promise<Event[]> {
      const flushed: Event[] = [];
      while (pendingDelayed.length > 0) {
        const item = pendingDelayed.shift()!;
        if (awaitDelay && item.delayMs > 0) {
          await new Promise((r) => setTimeout(r, item.delayMs));
        }
        flushed.push(publishNext(item.payload));
      }
      return flushed;
    },

    /** Re-publish an already-emitted event to test duplicate suppression. */
    injectDuplicate(ev: Event): void {
      client.publish(ev);
    },
  };
}
