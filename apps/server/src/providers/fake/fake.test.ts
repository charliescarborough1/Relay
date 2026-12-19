import * as contracts from "@relay/contracts";
import { describe, expect, test } from "vitest";
import type { z } from "zod";
import { createFakeProvider } from "./index.ts";

type Attempt = z.infer<typeof contracts.attempt>;
type Decision = z.infer<typeof contracts.decision>;

function makeAttempt(overrides: Partial<Attempt> = {}): Attempt {
  return contracts.attempt.parse({
    id: "att-1",
    revision: 0,
    runId: "run-1",
    taskId: "task-1",
    execution: "managed",
    roleVersion: {
      id: "role-1",
      revision: 0,
      projectId: "proj-1",
      versionId: "rv-1",
      name: "Engineer",
      provider: "fake",
      model: "fake-1",
      instructions: "Inspect the repo",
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
  id = `dec-${attemptId}`,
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

async function collectEvents(iter: AsyncIterable<contracts.Event>) {
  const out: contracts.Event[] = [];
  for await (const item of iter) out.push(item);
  return out;
}

describe("runtime: deterministic fake provider (R-15)", () => {
  test("returns read-only summary, edit diff, and usage", async () => {
    const provider = createFakeProvider({ scenario: "summary" });
    expect(await provider.health()).toMatchObject({
      provider: "fake",
      available: true,
    });
    const attempt = makeAttempt();
    const handle = await provider.start(attempt);
    expect(handle).toMatch(/^fake-thread-/);
    const events = await collectEvents(provider.events(attempt));
    expect(events.map((e) => e.data.summary)).toEqual([
      "Started fake run (summary)",
      "Read-only summary: 2 files inspected, no changes made",
    ]);
    expect(await provider.usage(attempt)).toEqual({ tokens: 120, cost: 0 });

    const editProvider = createFakeProvider({ scenario: "edit_diff" });
    const editAttempt = makeAttempt({ id: "att-edit" });
    await editProvider.start(editAttempt);
    const editEvents = await collectEvents(editProvider.events(editAttempt));
    expect(editEvents.some((e) => e.type === "artifact.created")).toBe(true);
  });

  test("mediates approval grant and deny and rejects duplicate response", async () => {
    const provider = createFakeProvider({ scenario: "approval" });
    const grantAttempt = makeAttempt({ id: "att-grant" });
    await provider.start(grantAttempt);

    const collected: contracts.Event[] = [];
    const reader = (async () => {
      for await (const ev of provider.events(grantAttempt)) {
        collected.push(ev);
        if (ev.type === "decision.requested") {
          await provider.respond(
            grantAttempt,
            makeDecision(grantAttempt.id, "grant", ev.data.decisionId),
          );
          await expect(
            provider.respond(
              grantAttempt,
              makeDecision(grantAttempt.id, "grant", ev.data.decisionId),
            ),
          ).rejects.toMatchObject({ code: "stale_state" });
        }
      }
    })();
    await reader;
    expect(collected.some((e) => e.type === "decision.resolved")).toBe(true);
    expect(collected.some((e) => e.type === "artifact.created")).toBe(true);

    const denyAttempt = makeAttempt({ id: "att-deny" });
    await provider.start(denyAttempt);
    const denied: contracts.Event[] = [];
    for await (const ev of provider.events(denyAttempt)) {
      denied.push(ev);
      if (ev.type === "decision.requested") {
        await provider.respond(
          denyAttempt,
          makeDecision(denyAttempt.id, "deny", ev.data.decisionId),
        );
      }
    }
    expect(denied.some((e) => e.type === "artifact.created")).toBe(false);
    expect(denied.at(-1)?.data.summary).toContain("Stopped without executing");
  });

  test("supports interrupt, steer, lost connection, auth failure, and unsupported version", async () => {
    const interruptProvider = createFakeProvider({ scenario: "interrupt" });
    const intAttempt = makeAttempt({ id: "att-int" });
    await interruptProvider.start(intAttempt);
    const intEvents: contracts.Event[] = [];
    for await (const ev of interruptProvider.events(intAttempt)) {
      intEvents.push(ev);
      if (intEvents.length === 1) {
        await interruptProvider.steer(intAttempt, "Focus on tests");
        await interruptProvider.interrupt(intAttempt);
      }
    }
    expect(intEvents.some((e) => e.data.summary.includes("Steered:"))).toBe(
      true,
    );
    expect(intEvents.at(-1)?.data.summary).toBe("Turn interrupted");

    const lostProvider = createFakeProvider({ scenario: "lost_connection" });
    const lostAttempt = makeAttempt({ id: "att-lost" });
    await lostProvider.start(lostAttempt);
    await expect(
      collectEvents(lostProvider.events(lostAttempt)),
    ).rejects.toMatchObject({ code: "provider_unavailable" });

    const badVer = createFakeProvider({ scenario: "unsupported_version" });
    expect((await badVer.health()).available).toBe(false);
    await expect(badVer.start(makeAttempt())).rejects.toMatchObject({
      code: "unsupported",
    });

    const badAuth = createFakeProvider({ scenario: "auth_failure" });
    expect((await badAuth.health()).available).toBe(false);
    await expect(badAuth.start(makeAttempt())).rejects.toMatchObject({
      code: "unauthenticated",
    });
  });

  test("resumes thread only when project, role, and workspace match", async () => {
    const provider = createFakeProvider({ scenario: "summary" });
    const base = makeAttempt({ id: "att-1" });
    const handle = await provider.start(base);
    await collectEvents(provider.events(base));

    const wrongProject = makeAttempt({
      id: "att-2",
      providerHandle: handle,
      roleVersion: { ...base.roleVersion, projectId: "proj-2" },
    });
    await expect(provider.resume(wrongProject)).rejects.toMatchObject({
      code: "denied_scope",
    });

    const wrongRole = makeAttempt({
      id: "att-3",
      providerHandle: handle,
      roleVersion: { ...base.roleVersion, id: "role-2" },
    });
    await expect(provider.resume(wrongRole)).rejects.toMatchObject({
      code: "denied_scope",
    });

    const wrongWorkspace = makeAttempt({
      id: "att-4",
      providerHandle: handle,
      workspaceId: "ws-2",
    });
    await expect(provider.resume(wrongWorkspace)).rejects.toMatchObject({
      code: "denied_scope",
    });

    const matching = makeAttempt({ id: "att-5", providerHandle: handle });
    expect(await provider.resume(matching)).toBe(handle);
    const resumedEvents = await collectEvents(provider.events(matching));
    expect(resumedEvents.length).toBeGreaterThan(0);
  });
});
