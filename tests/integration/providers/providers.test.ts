import { expect, test } from "vitest";
import { event, type Adapter, type Event } from "@relay/contracts";
import { createExampleProjectsSnapshot } from "../../fixtures/examples.ts";
import { createFailingFakeAgent } from "../../fixtures/fake-agent.ts";
import { runProviderConformanceSuite } from "./conformance.ts";

function createDeterministicFakeProvider(): Adapter {
  let seq = 1;
  let interrupted = false;
  return {
    async health() {
      return {
        provider: "fake",
        available: true,
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: true,
          usage: true,
          interactive: false,
        },
      };
    },
    async start(ctx) {
      interrupted = false;
      return `fake-handle-${ctx.id}`;
    },
    async *events(ctx): AsyncIterable<Event> {
      yield event.parse({
        v: 1,
        seq: seq++,
        type: "attempt.changed",
        projectId: ctx.roleVersion.projectId,
        taskId: ctx.taskId,
        attemptId: ctx.id,
        at: "2026-12-14T00:00:01Z",
        data: { summary: "Fake run started" },
      });
      if (!interrupted) {
        yield event.parse({
          v: 1,
          seq: seq++,
          type: "artifact.created",
          projectId: ctx.roleVersion.projectId,
          taskId: ctx.taskId,
          attemptId: ctx.id,
          at: "2026-12-14T00:00:02Z",
          data: { summary: "Produced synthetic summary" },
        });
      }
    },
    async respond() {},
    async interrupt() {
      interrupted = true;
    },
    async resume(ctx) {
      return `fake-resumed-${ctx.id}`;
    },
    async steer() {},
    async usage() {
      return { tokens: 120, cost: 0 };
    },
  };
}

runProviderConformanceSuite(
  "deterministic fake provider",
  createDeterministicFakeProvider,
  () => {
    const snap = createExampleProjectsSnapshot();
    return {
      attempt: snap.attempts[0]!,
      decision: snap.decisions[0]!,
    };
  },
);

test("providers: outage and failure modes fail closed without silent success", async () => {
  const snap = createExampleProjectsSnapshot();
  const attempt = snap.attempts[0]!;
  const dec = snap.decisions[0]!;

  const outage = createFailingFakeAgent({ mode: "unavailable" });
  expect((await outage.health()).available).toBe(false);
  await expect(outage.start(attempt)).rejects.toMatchObject({
    code: "provider_unavailable",
  });

  const timeout = createFailingFakeAgent({ mode: "timeout_unknown" });
  const events: Event[] = [];
  await expect(
    (async () => {
      for await (const ev of timeout.events(attempt)) events.push(ev);
    })(),
  ).rejects.toThrow("unknown outcome");
  expect(events).toHaveLength(2);

  const respondFail = createFailingFakeAgent({ mode: "respond_fails" });
  await expect(respondFail.respond(attempt, dec)).rejects.toThrow(
    "Simulated approval delivery failure",
  );
});
