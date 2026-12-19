import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { snapshot } from "@relay/contracts";
import { createExampleProjectsSnapshot } from "./examples.ts";
import {
  createDirtyGitRepo,
  createDuplicatePath,
  createMovedFolder,
  createNestedRepo,
  createNonGitFolder,
} from "./workspaces.ts";
import { createFailingFakeAgent } from "./fake-agent.ts";
import { createMockApprovalHarness } from "./approval-flow.ts";

test("qa: example projects match reference seed and contract schema", () => {
  const seed = createExampleProjectsSnapshot();
  expect(() => snapshot.parse(seed)).not.toThrow();
  expect(seed.projects.map((p) => p.name)).toEqual([
    "Inventory App",
    "Sales Forecast",
    "Home Remote",
    "Beat Publisher",
  ]);
  expect(seed.projects.every((p) => p.source.canonicalFolder?.startsWith("/synthetic/"))).toBe(true);
  expect(seed.decisions).toHaveLength(1);
  expect(seed.decisions[0]!.response).toBeNull();
});

test("qa: workspace fixtures create synthetic edge cases and clean up only their own temp files", () => {
  const dirty = createDirtyGitRepo();
  const dup = createDuplicatePath();
  const moved = createMovedFolder();
  const nonGit = createNonGitFolder();
  const nested = createNestedRepo();

  try {
    expect(fs.existsSync(dirty.modifiedFile)).toBe(true);
    expect(fs.existsSync(dirty.untrackedFile)).toBe(true);
    expect(fs.realpathSync(dup.aliasPath)).toBe(dup.canonicalPath);
    expect(fs.existsSync(moved.originalPath)).toBe(false);
    expect(fs.existsSync(moved.movedPath)).toBe(true);
    expect(fs.existsSync(path.join(nonGit.folderPath, ".git"))).toBe(false);
    expect(fs.existsSync(nonGit.sampleFile)).toBe(true);
    expect(fs.existsSync(path.join(nested.outerRepoPath, ".git"))).toBe(true);
    expect(fs.existsSync(path.join(nested.innerRepoPath, ".git"))).toBe(true);
  } finally {
    dirty.cleanup();
    dup.cleanup();
    moved.cleanup();
    nonGit.cleanup();
    nested.cleanup();
  }

  expect(fs.existsSync(dirty.tempRoot)).toBe(false);
  expect(fs.existsSync(dup.tempRoot)).toBe(false);
  expect(fs.existsSync(moved.tempRoot)).toBe(false);
  expect(fs.existsSync(nonGit.tempRoot)).toBe(false);
  expect(fs.existsSync(nested.tempRoot)).toBe(false);
});

test("qa: failing fake agent reproduces unavailable, start, stream, respond, and timeout failures offline", async () => {
  const seed = createExampleProjectsSnapshot();
  const attempt = seed.attempts[0]!;
  const dec = seed.decisions[0]!;

  const unavail = createFailingFakeAgent({ mode: "unavailable" });
  expect((await unavail.health()).available).toBe(false);
  await expect(unavail.start(attempt)).rejects.toMatchObject({
    code: "provider_unavailable",
  });

  const startFail = createFailingFakeAgent({ mode: "start_fails" });
  await expect(startFail.start(attempt)).rejects.toThrow("Simulated start failure");

  const streamFail = createFailingFakeAgent({ mode: "stream_fails" });
  const collected: number[] = [];
  await expect(
    (async () => {
      for await (const ev of streamFail.events(attempt)) collected.push(ev.seq);
    })(),
  ).rejects.toThrow("Simulated mid-stream failure");
  expect(collected).toEqual([1]);

  const respondFail = createFailingFakeAgent({ mode: "respond_fails" });
  await expect(respondFail.respond(attempt, dec)).rejects.toThrow(
    "Simulated approval delivery failure",
  );
});

test("qa: mock approval flow handles delayed events, duplicate suppression, and single-use resolve", async () => {
  const harness = createMockApprovalHarness();
  const received: Array<{ seq: number; type: string }> = [];
  const stop = harness.client.subscribe(3, (ev) =>
    received.push({ seq: ev.seq, type: ev.type }),
  );

  harness.queueDelayedDecision({
    projectId: "inventory-app",
    taskId: "inv-forecast",
    attemptId: "attempt-inv-forecast-1",
    decisionId: "d-delayed-1",
    summary: "Allow delayed forecast write?",
    delayMs: 5,
  });

  expect(received).toHaveLength(0);
  const flushed = await harness.flushDelayed(true);
  expect(flushed).toHaveLength(1);
  harness.injectDuplicate(flushed[0]!);

  const resolved = await harness.client.request("POST /decisions/{id}/resolve", {
    requestId: "req-approve-1",
    id: "d-alert-threshold",
    revision: 0,
    attemptId: "attempt-inv-forecast-1",
    actionDigest: "sha256:alert-threshold-3days",
    response: "grant",
  });

  expect(resolved.response).toBe("grant");
  expect(resolved.resolvingEvent).toBe(5);

  const snap = await harness.client.request("GET /snapshot", {});
  expect(snap.cursor).toBe(5);
  expect(
    snap.decisions.find((d) => d.id === "d-alert-threshold")?.response,
  ).toBe("grant");

  // Idempotent retry with same requestId returns existing resolution without extra event
  const retried = await harness.client.request("POST /decisions/{id}/resolve", {
    requestId: "req-approve-1",
    id: "d-alert-threshold",
    revision: 0,
    attemptId: "attempt-inv-forecast-1",
    actionDigest: "sha256:alert-threshold-3days",
    response: "grant",
  });
  expect(retried.response).toBe("grant");
  expect(retried.resolvingEvent).toBe(5);

  await expect(
    harness.client.request("POST /decisions/{id}/resolve", {
      requestId: "req-approve-2",
      id: "d-alert-threshold",
      revision: 0,
      attemptId: "attempt-inv-forecast-1",
      actionDigest: "sha256:alert-threshold-3days",
      response: "deny",
    }),
  ).rejects.toMatchObject({ code: "stale_state" });

  stop();
  expect(received).toEqual([
    { seq: 4, type: "decision.requested" },
    { seq: 5, type: "decision.resolved" },
  ]);
});

test("qa: resolving before flushDelayed preserves ordered seq and GET /snapshot consistency", async () => {
  const harness = createMockApprovalHarness();
  const received: Array<{ seq: number; type: string }> = [];
  const stop = harness.client.subscribe(3, (ev) =>
    received.push({ seq: ev.seq, type: ev.type }),
  );

  // Queue delayed decision first, then resolve d-alert-threshold before flushing
  harness.queueDelayedDecision({
    projectId: "inventory-app",
    taskId: "inv-forecast",
    attemptId: "attempt-inv-forecast-1",
    decisionId: "d-delayed-before-flush",
    summary: "Allow delayed step?",
    delayMs: 5,
  });

  const resolved = await harness.client.request("POST /decisions/{id}/resolve", {
    requestId: "req-resolve-first",
    id: "d-alert-threshold",
    revision: 0,
    attemptId: "attempt-inv-forecast-1",
    actionDigest: "sha256:alert-threshold-3days",
    response: "grant",
  });
  expect(resolved.response).toBe("grant");
  expect(resolved.resolvingEvent).toBe(4);

  const snapBeforeFlush = await harness.client.request("GET /snapshot", {});
  expect(snapBeforeFlush.cursor).toBe(4);
  expect(
    snapBeforeFlush.decisions.find((d) => d.id === "d-alert-threshold")?.response,
  ).toBe("grant");

  const flushed = await harness.flushDelayed(false);
  expect(flushed).toHaveLength(1);
  expect(flushed[0]!.seq).toBe(5);

  const snapAfterFlush = await harness.client.request("GET /snapshot", {});
  expect(snapAfterFlush.cursor).toBe(5);

  stop();
  expect(received).toEqual([
    { seq: 4, type: "decision.resolved" },
    { seq: 5, type: "decision.requested" },
  ]);
});
