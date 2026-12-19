import { expect, test } from "vitest";
import {
  roleVersion,
  fixtures,
  transition,
  transitionProcess,
  resolveDecision,
  validGraph,
  routes,
  session,
  event,
} from "./index.ts";
test("review and explicit approval are mandatory for managed work", () => {
  const ready = fixtures().tasks[0]!;
  expect(() => transition(ready, "review")).toThrow();
  const running = transition(ready, "running");
  expect(() => transition(running, "accepted", "exit")).toThrow();
  const review = transition(running, "review");
  expect(() => transition(review, "accepted", "exit")).toThrow();
  expect(transition(review, "accepted", "approve").status).toBe("accepted");
  const manual = { ...ready, execution: "manual" as const };
  expect(() => transition(manual, "accepted", "complete", "other")).toThrow();
  expect(transition(manual, "accepted", "complete", manual.owner).status).toBe(
    "accepted",
  );
  expect(() => transitionProcess("unknown", "starting")).toThrow();
  expect(() => transitionProcess("failed", "running")).toThrow();
});
test("reject cyclic or dangling steps", () => {
  const a = { id: "a", predecessors: ["b"] };
  expect(validGraph([a])).toBe(false);
  expect(validGraph([a, { id: "b", predecessors: ["a"] }])).toBe(false);
  expect(validGraph([a, { id: "b", predecessors: [] }])).toBe(true);
});
test("single-use scoped decisions", () => {
  const req = {
    requestId: "r",
    id: "d",
    revision: 0,
    attemptId: "a",
    actionDigest: "hash",
    response: "grant" as const,
  };
  const pending = {
    id: "d",
    revision: 0,
    attemptId: "a",
    actionDigest: "hash",
    projectId: "p",
    scope: [],
    expiresAt: "2026-12-14T00:00:00Z",
    response: null,
    resolvingEvent: null,
  };
  expect(() =>
    resolveDecision(pending, req, 1, Date.parse(pending.expiresAt)),
  ).toThrow();
  expect(() =>
    resolveDecision(pending, { ...req, attemptId: "b" }, 1, 0),
  ).toThrow();
  expect(() =>
    resolveDecision(resolveDecision(pending, req, 1, 0), req, 2, 0),
  ).toThrow();
});
test("request IDs and edit revisions required, no persisted input", () => {
  for (const [key, r] of Object.entries(routes))
    if (!key.startsWith("GET"))
      expect(r.input.safeParse({}).success).toBe(false);
  const edit = routes["PATCH /projects/{id}"].input;
  const args = { id: "a", changes: { name: "new" }, requestId: "r" };
  expect(edit.safeParse(args).success).toBe(false);
  expect(edit.parse({ ...args, revision: 0 }).changes).toEqual(args.changes);
  expect(
    session.safeParse({
      id: "s",
      revision: 0,
      projectId: "p",
      roleId: "r",
      runtimeIdentity: "t",
      verifiedAt: "2026-12-14T00:00:00Z",
      attachMode: "viewer",
      state: "running",
      input: "x",
    }).success,
  ).toBe(false);
});
test("only known event versions", () => {
  const item = {
    v: 1,
    seq: 318,
    type: "decision.requested",
    projectId: "inventory",
    taskId: "forecast",
    attemptId: "run-08",
    at: "2026-12-13T18:30:00Z",
    data: { decisionId: "d-17", summary: "Allow test?" },
  };
  expect(event.parse(item)).toEqual(item);
  expect(() => event.parse({ ...item, v: 2 })).toThrow();
});
test("a role snapshot freezes nested permissions independently", () => {
  const role = fixtures().roles[0]!;
  const version = roleVersion.parse({ ...role, versionId: "v1" });
  role.policy.push("read");
  expect(version.policy).toEqual([]);
  expect(Object.isFrozen(version.policy)).toBe(true);
});
