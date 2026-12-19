import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { fixtures, type Event } from "@relay/contracts";
import { openDatabase, openStore, StoreError, type Store } from "./index.ts";

let dir: string, file: string, store: Store;
const open: Store[] = [];
const clock = () => Date.parse("2026-12-14T00:00:00Z");
const me = "user";
let n = 0;
const rid = () => "r" + n++;

function connect() {
  const s = openStore(file, { now: clock });
  open.push(s);
  return s;
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-store-"));
  file = join(dir, "relay.db");
  store = connect();
});
afterEach(() => {
  for (const s of open.splice(0))
    try {
      s.close();
    } catch {}
  rmSync(dir, { recursive: true, force: true });
});

const code = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    if (error instanceof StoreError) return error.code;
    throw error;
  }
  return "ok";
};
const addProject = (name = "Synthetic", folder = "/synthetic/" + n) =>
  store.request(me, "POST /projects", {
    requestId: rid(),
    name,
    source: {
      kind: "folder",
      canonicalFolder: folder,
      repoIdentity: null,
      available: true,
    },
  });
const addRole = (projectId: string) => {
  const { id, projectId: _, revision, ...role } = fixtures().roles[0]!;
  return store.request(me, "POST /projects/{id}/roles", {
    requestId: rid(),
    id: projectId,
    role,
  });
};
const addTask = (
  projectId: string,
  id: string,
  extra: {
    predecessors?: string[];
    status?: "draft" | "blocked" | "ready";
    execution?: "managed" | "manual";
    owner?: string;
  } = {},
) =>
  store.request(me, "POST /projects/{id}/tasks", {
    requestId: rid(),
    id: projectId,
    execution: extra.execution ?? "managed",
    status: extra.status ?? "ready",
    task: {
      id,
      title: id,
      owner: extra.owner ?? me,
      criteria: ["done"],
      outputs: [],
      scope: [],
      predecessors: extra.predecessors ?? [],
    },
  });
const patch = (
  id: string,
  revision: number,
  changes: Parameters<typeof store.request<"PATCH /tasks/{id}">>[2]["changes"],
) =>
  store.request(me, "PATCH /tasks/{id}", {
    requestId: rid(),
    id,
    revision,
    changes,
  });
const summary = (id: string) =>
  store.summaries().find((s) => s.projectId === id)!;
/** Stands in for the run service (job 14). */
function addAttempt(taskId: string, projectId: string) {
  const role = addRole(projectId);
  store.mutate(me, "test", { requestId: rid() }, (db) => {
    const run = { id: "run", revision: 0, taskId };
    db.prepare("INSERT INTO runs VALUES ('run', ?, 0, ?)").run(
      taskId,
      JSON.stringify({
        ...run,
        execution: "managed",
        state: "running",
        attemptIds: ["att"],
        createdAt: "2026-12-14T00:00:00Z",
      }),
    );
    db.prepare("INSERT INTO attempts VALUES ('att', 'run', ?, 0, ?)").run(
      taskId,
      JSON.stringify({
        id: "att",
        revision: 0,
        runId: "run",
        taskId,
        execution: "managed",
        roleVersion: store.roleVersions(role.id)[0],
        providerHandle: null,
        state: "running",
        lease: null,
        heartbeat: null,
        workspaceId: null,
        usage: { tokens: null, cost: null },
        startedAt: null,
        endedAt: null,
        outcome: null,
        retryOf: null,
      }),
    );
    return null;
  });
}

test("empty store and empty project", () => {
  expect(store.snapshot()).toEqual({ ...fixtures(0), cursor: 0 });
  expect(store.summaries()).toEqual([]);
  expect(store.eventsAfter(0)).toEqual([]);
  const p = addProject();
  expect(summary(p.id)).toMatchObject({
    status: "no_tasks",
    completed: 0,
    total: 0,
  });
  expect(p.lastMeaningfulEvent).toBeNull();
  expect(store.getDraft(p.id)).toMatchObject({ revision: 0, body: "" });
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("reopening returns identical tasks, drafts, notes and history", () => {
  const p = addProject();
  const role = addRole(p.id);
  addTask(p.id, "a", { owner: role.id });
  addTask(p.id, "b", { predecessors: ["a"], status: "blocked" });
  store.request(me, "PATCH /projects/{id}", {
    requestId: rid(),
    id: p.id,
    revision: 0,
    changes: { manualNote: "Left off at ünïcode 'quotes'\nline two" },
  });
  store.request(me, "POST /tasks/{id}/messages", {
    requestId: rid(),
    id: "a",
    audience: role.id,
    body: "context",
  });
  store.saveDraft(me, {
    requestId: rid(),
    projectId: p.id,
    revision: 0,
    body: "next objective",
    route: role.id,
  });
  const before = [
    store.snapshot(),
    store.getDraft(p.id),
    store.eventsAfter(0),
    store.roleVersions(role.id),
  ];
  store.close();
  store = connect();
  expect([
    store.snapshot(),
    store.getDraft(p.id),
    store.eventsAfter(0),
    store.roleVersions(role.id),
  ]).toEqual(before);
  expect(store.snapshot().tasks).toHaveLength(2);
});

test("a duplicate request ID writes once, also after reopening", () => {
  const input = {
    requestId: "same",
    name: "Once",
    source: {
      kind: "bookmark" as const,
      canonicalFolder: null,
      repoIdentity: null,
      url: "https://example.invalid/x",
      available: false,
    },
  };
  const first = store.request(me, "POST /projects", input);
  expect(store.request(me, "POST /projects", input)).toEqual(first);
  store.close();
  store = connect();
  expect(store.request(me, "POST /projects", input)).toEqual(first);
  expect(store.snapshot().projects).toHaveLength(1);
  expect(store.eventsAfter(0)).toHaveLength(1);
  expect(
    code(() =>
      store.request(me, "POST /projects", { ...input, name: "Other" }),
    ),
  ).toBe("invalid_input");

  // A retried edit returns its result instead of a false conflict.
  const edit = {
    requestId: "edit",
    id: first.id,
    revision: 0,
    changes: { name: "Renamed" },
  };
  const renamed = store.request(me, "PATCH /projects/{id}", edit);
  expect(store.request(me, "PATCH /projects/{id}", edit)).toEqual(renamed);
  expect(store.cursor()).toBe(2);
});

test("stale edits from a second connection conflict and write nothing", () => {
  const p = addProject();
  addTask(p.id, "a");
  const other = connect();
  patch("a", 0, { title: "first" });
  const cursor = store.cursor();
  expect(
    code(() =>
      other.request(me, "PATCH /tasks/{id}", {
        requestId: rid(),
        id: "a",
        revision: 0,
        changes: { title: "second" },
      }),
    ),
  ).toBe("stale_state");
  const draft = { projectId: p.id, revision: 0, route: "auto" };
  store.saveDraft(me, { ...draft, requestId: rid(), body: "one" });
  expect(
    code(() =>
      other.saveDraft(me, { ...draft, requestId: rid(), body: "two" }),
    ),
  ).toBe("stale_state");
  expect(other.snapshot().tasks[0]!.title).toBe("first");
  expect(other.getDraft(p.id).body).toBe("one");
  expect(store.cursor()).toBe(cursor);
});

test("dependency cycles, gaps, scope and readiness are rejected", () => {
  const p = addProject();
  const q = addProject();
  addTask(p.id, "a", { status: "draft" });
  addTask(p.id, "b", { predecessors: ["a"], status: "blocked" });
  addTask(p.id, "c", { predecessors: ["b"], status: "blocked" });
  addTask(q.id, "z");
  const cursor = store.cursor();
  for (const predecessors of [["c"], ["a"], ["z"], ["missing"], ["b", "b"]])
    expect(code(() => patch("a", 0, { predecessors }))).toBe("invalid_input");
  expect(
    code(() => addTask(p.id, "d", { predecessors: ["d"], status: "draft" })),
  ).toBe("invalid_input");
  expect(code(() => addTask(p.id, "e", { predecessors: ["a"] }))).toBe(
    "invalid_input",
  );
  expect(code(() => patch("b", 0, { status: "ready" }))).toBe("invalid_input");
  expect(code(() => addTask(p.id, "a"))).toBe("invalid_input");
  expect(code(() => addTask(p.id, "f", { owner: addRole(q.id).id }))).toBe(
    "denied_scope",
  );
  expect(store.snapshot().tasks.map((t) => [t.id, t.revision])).toEqual([
    ["a", 0],
    ["b", 0],
    ["c", 0],
    ["z", 0],
  ]);
  expect(store.cursor()).toBe(cursor + 1); // only the role above
  expect(patch("c", 0, { status: "cancelled" }).status).toBe("cancelled");
});

test("invalid input and unimplemented routes fail closed", () => {
  const p = addProject("One", "/synthetic/dup");
  expect(code(() => addProject("Two", "/synthetic/dup"))).toBe("invalid_input");
  expect(
    code(() =>
      store.request(me, "PATCH /projects/{id}", {
        requestId: rid(),
        id: p.id,
        revision: 0,
        changes: { name: "  " },
      }),
    ),
  ).toBe("invalid_input");
  expect(code(() => store.request("", "POST /projects", {} as never))).toBe(
    "invalid_input",
  );
  expect(
    code(() =>
      store.request("", "PATCH /projects/{id}", {
        requestId: rid(),
        id: p.id,
        revision: 0,
        changes: {},
      }),
    ),
  ).toBe("denied_scope");
  expect(
    code(() =>
      store.request(me, "PATCH /tasks/{id}", {
        requestId: rid(),
        id: "no",
        revision: 0,
        changes: {},
      }),
    ),
  ).toBe("not_found");
  expect(code(() => store.request(me, "GET /providers", {}))).toBe(
    "unsupported",
  );
  expect(store.snapshot().projects).toHaveLength(1);
});

test("review rules, progress and status priority", () => {
  const p = addProject();
  const role = addRole(p.id);
  const review = (
    actor: string,
    id: string,
    revision: number,
    result: "accept" | "changes",
  ) =>
    store.request(actor, "POST /tasks/{id}/review", {
      requestId: rid(),
      id,
      revision,
      result,
      evidence: [],
    });
  addTask(p.id, "a", { owner: role.id });
  addTask(p.id, "m", { execution: "manual" });
  addTask(p.id, "x");
  patch("x", 0, { status: "cancelled" });
  expect(summary(p.id)).toMatchObject({ status: "queued", total: 2 });
  expect(code(() => review(me, "a", 0, "accept"))).toBe("invalid_input");
  patch("a", 0, { status: "running" });
  expect(summary(p.id).status).toBe("in_progress");
  patch("a", 1, { status: "review" });
  expect(summary(p.id).status).toBe("needs_input");
  expect(code(() => review(role.id, "a", 2, "accept"))).toBe("denied_scope");
  expect(review(me, "a", 2, "changes").status).toBe("ready");
  patch("a", 3, { status: "running" });
  patch("a", 4, { status: "review" });
  expect(review(me, "a", 5, "accept").status).toBe("accepted");
  expect(code(() => patch("a", 6, { title: "late" }))).toBe("invalid_input");
  expect(review(me, "m", 0, "accept").status).toBe("accepted");
  expect(summary(p.id)).toMatchObject({
    status: "complete",
    completed: 2,
    total: 2,
  });
});

test("decisions resolve once, match their action and expire", () => {
  const p = addProject();
  addTask(p.id, "a");
  addAttempt("a", p.id);
  const ask = (id: string, expiresAt: string) =>
    store.requestDecision("service", {
      requestId: rid(),
      id,
      attemptId: "att",
      actionDigest: "hash",
      scope: ["test"],
      expiresAt,
    });
  ask("old", "2026-12-13T00:00:00Z");
  expect(summary(p.id).needsInput.decisions).toBe(0);
  ask("d", "2026-12-15T00:00:00Z");
  expect(summary(p.id)).toMatchObject({ status: "needs_input" });
  const resolve = (extra: object = {}) =>
    store.request(me, "POST /decisions/{id}/resolve", {
      requestId: rid(),
      id: "d",
      revision: 0,
      attemptId: "att",
      actionDigest: "hash",
      response: "grant",
      ...extra,
    });
  expect(code(() => resolve({ actionDigest: "other" }))).toBe("denied_scope");
  expect(code(() => resolve({ id: "old" }))).toBe("denied_scope");
  const cursor = store.cursor();
  const done = resolve();
  expect(done).toMatchObject({
    response: "grant",
    revision: 1,
    resolvingEvent: cursor + 1,
  });
  expect(code(() => resolve())).toBe("stale_state");
  expect(code(() => resolve({ revision: 1 }))).toBe("stale_state");
});

test("events replay once in order and retired cursors expire", () => {
  const seen: number[] = [];
  addProject();
  const stop = store.subscribe(0, (e: Event) => {
    seen.push(e.seq);
    if (e.seq === 2) addProject(); // a write from inside a subscriber
  });
  store.subscribe(0, () => {
    throw Error("broken subscriber");
  });
  addProject();
  stop();
  addProject();
  expect(seen).toEqual([1, 2, 3]);
  store.pruneEvents(2);
  expect(code(() => store.eventsAfter(1))).toBe("cursor_expired");
  expect(code(() => store.eventsAfter(99))).toBe("cursor_expired");
  expect(store.eventsAfter(2).map((e) => e.seq)).toEqual([3, 4]);
  store.pruneEvents(99);
  addProject();
  expect(store.eventsAfter(4).map((e) => e.seq)).toEqual([5]);
});

test("schema enforces keys, immutability and versions", () => {
  const p = addProject();
  addRole(p.id);
  store.close();
  const db = openDatabase(file);
  expect(() =>
    db.exec("INSERT INTO task_dependencies VALUES ('x','y','z')"),
  ).toThrow(/FOREIGN KEY/);
  expect(() => db.exec("DELETE FROM projects")).toThrow(/FOREIGN KEY/);
  expect(() => db.exec("DELETE FROM role_versions")).toThrow(/immutable/);
  expect(() => db.exec("UPDATE projects SET revision = 9")).toThrow(/CHECK/);
  db.exec("PRAGMA user_version = 9");
  db.close();
  expect(() => openDatabase(file)).toThrow(/newer/);
});

test("a failed migration leaves the database unchanged", () => {
  store.close();
  const path = join(dir, "broken.db");
  expect(() =>
    openDatabase(path, [
      {
        version: 1,
        up: (sql) => sql("CREATE TABLE t (a); NOT SQL;"),
      },
    ]),
  ).toThrow();
  const db = openDatabase(path, []);
  expect(db.prepare("SELECT count(*) c FROM sqlite_schema").get()!.c).toBe(0);
  db.close();
});

test("DELETE /projects/{id} removes a project and its dependent records while preserving immutability trigger", () => {
  const first = addProject();
  const second = addProject();
  const role = addRole(first.id);
  addRole(second.id);
  addTask(first.id, role.id);
  store.request(me, "PUT /projects/{id}/draft", {
    requestId: "draft-del-1",
    id: first.id,
    revision: 0,
    body: "wip note",
    route: role.id,
  });

  // Stale revision is rejected.
  expect(
    code(() =>
      store.request(me, "DELETE /projects/{id}", {
        requestId: "del-stale",
        id: first.id,
        revision: 99,
      }),
    ),
  ).toBe("stale_state");

  const req = {
    requestId: "del-first",
    id: first.id,
    revision: first.revision,
  };
  const deleted = store.request(me, "DELETE /projects/{id}", req);
  expect(deleted).toEqual({ id: first.id, deleted: true });
  // Idempotent replay succeeds.
  expect(store.request(me, "DELETE /projects/{id}", req)).toEqual(deleted);

  const snap = store.snapshot();
  expect(snap.projects.map((p) => p.id)).toEqual([second.id]);
  expect(snap.roles.every((r) => r.projectId === second.id)).toBe(true);
  expect(snap.tasks).toEqual([]);

  // Deleting again with a fresh requestId returns not_found.
  expect(
    code(() =>
      store.request(me, "DELETE /projects/{id}", {
        requestId: "del-again",
        id: first.id,
        revision: first.revision,
      }),
    ),
  ).toBe("not_found");

  // role_versions_no_delete trigger remains enforced for remaining projects.
  store.close();
  const db = openDatabase(file);
  expect(() => db.exec("DELETE FROM role_versions")).toThrow(/immutable/);
  db.close();
});
