import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { fixtures } from "@relay/contracts";
import { readGitMetadata } from "../discovery/git.ts";
import { createOllamaProvider } from "../providers/ollama/index.ts";
import { queueMigration } from "../scheduler/migration.ts";
import { coreMigration, openStore, type Store } from "../store/index.ts";
import { createSummaryService, summaryMigration } from "./index.ts";

const me = "user";
let dir: string, repo: string, sha: string, store: Store;
let mode: "ok" | "hang" | "missing";
let prompts: string[];
let n = 0;
const rid = () => "r" + n++;

const fetch = (async (url: string, init: RequestInit) => {
  if (url.endsWith("/api/tags"))
    return Response.json({
      models: mode === "missing" ? [] : [{ name: "tiny:latest" }],
    });
  prompts.push(JSON.parse(init.body as string).messages[1].content);
  if (mode === "hang") return new Promise<Response>(() => {});
  return new Response(
    JSON.stringify({ message: { content: "Add a test." }, done: true }),
  );
}) as typeof globalThis.fetch;

const service = (timeoutMs = 5000) =>
  createSummaryService({
    store,
    ollama: createOllamaProvider({ fetch, timeoutMs }),
    now: () => Date.parse("2026-12-14T00:00:00Z"),
  });

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd: repo,
    encoding: "utf8",
  }).trim();

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "relay-summaries-")));
  repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, "a.txt"), "synthetic change\n");
  git("add", ".");
  git("commit", "-qm", "Add synthetic file", "--no-gpg-sign");
  sha = git("rev-parse", "HEAD");
  store = openStore(join(dir, "relay.db"), {
    migrations: [coreMigration, queueMigration, summaryMigration],
  });
  mode = "ok";
  prompts = [];
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function addProject(folder = repo, trust: "metadata" | "read" = "read") {
  const created = store.request(me, "POST /projects", {
    requestId: rid(),
    name: "Synthetic",
    source: {
      kind: "git",
      canonicalFolder: folder,
      repoIdentity: readGitMetadata(folder)?.repoIdentity ?? "git:none",
      available: true,
    },
  });
  return store.request(me, "PATCH /projects/{id}", {
    requestId: rid(),
    id: created.id,
    revision: created.revision,
    changes: { manualNote: "My own note", trust },
  });
}

/** A task, attempt, diff artifact and log, inserted as the run service would. */
function addRunOutput(projectId: string) {
  const { id, projectId: _, revision, ...fields } = fixtures().roles[0]!;
  const role = store.request(me, "POST /projects/{id}/roles", {
    requestId: rid(),
    id: projectId,
    role: fields,
  });
  const task = store.request(me, "POST /projects/{id}/tasks", {
    requestId: rid(),
    id: projectId,
    execution: "local",
    status: "ready",
    task: {
      id: "task-" + n++,
      title: "t",
      owner: role.id,
      criteria: ["c"],
      predecessors: [],
      scope: [],
      outputs: [],
    },
  });
  const at = "2026-12-14T00:00:00Z";
  const ids = { run: rid(), attempt: rid(), workspace: rid(), diff: rid() };
  store.mutate(me, "seed", { requestId: rid() }, (db) => {
    const insert = (table: string, values: (string | number | null)[]) =>
      db
        .prepare(
          `INSERT INTO ${table} VALUES (${values.map(() => "?").join()})`,
        )
        .run(...values);
    const run = {
      id: ids.run,
      revision: 0,
      taskId: task.id,
      execution: "local",
      state: "succeeded",
      attemptIds: [ids.attempt],
      createdAt: at,
    };
    insert("runs", [run.id, task.id, 0, JSON.stringify(run)]);
    const attempt = {
      id: ids.attempt,
      revision: 0,
      runId: run.id,
      taskId: task.id,
      execution: "local",
      roleVersion: { ...role, versionId: `${role.id}@0` },
      providerHandle: null,
      state: "succeeded",
      lease: null,
      heartbeat: null,
      workspaceId: null,
      usage: { tokens: null, cost: null },
      startedAt: null,
      endedAt: null,
      outcome: null,
      retryOf: null,
    };
    insert("attempts", [
      attempt.id,
      run.id,
      task.id,
      0,
      JSON.stringify(attempt),
    ]);
    const workspace = {
      id: ids.workspace,
      revision: 0,
      projectId,
      baseCommit: "base",
      branch: ids.workspace,
      path: join(dir, ids.workspace),
      writerLease: null,
    };
    insert("workspaces", [
      workspace.id,
      projectId,
      0,
      JSON.stringify(workspace),
    ]);
    const artifact = {
      id: ids.diff,
      workspaceId: workspace.id,
      attemptId: attempt.id,
      kind: "diff",
      contentHash: "h",
      result: "+ diff line",
      retainUntil: null,
    };
    insert("artifacts", [
      artifact.id,
      workspace.id,
      attempt.id,
      JSON.stringify(artifact),
    ]);
    insert("attempt_transcripts", [
      attempt.id,
      "s",
      JSON.stringify(["log line"]),
      "2026-12-14T00:00:00Z",
    ]);
    return null;
  });
  return ids;
}

const note = (id: string) =>
  store.snapshot().projects.find((p) => p.id === id)!.manualNote;

test("proposes from a commit, diff and log with provenance, offline", async () => {
  const project = addProject();
  const output = addRunOutput(project.id);
  expect(project.remoteAllowed).toBe(false);
  const result = await service().propose(me, {
    requestId: rid(),
    projectId: project.id,
    model: "tiny",
    evidence: [
      { kind: "commit", id: sha },
      { kind: "diff", id: output.diff },
      { kind: "log", id: output.attempt },
    ],
  });
  expect(prompts[0]).toContain("synthetic change");
  expect(prompts[0]).toContain("+ diff line");
  expect(prompts[0]).toContain("log line");
  expect(result).toMatchObject({
    status: "proposed",
    text: "Add a test.",
    provenance: {
      model: "tiny:latest",
      generatedAt: "2026-12-14T00:00:00.000Z",
      evidence: [{ id: sha }, { id: output.diff }, { id: output.attempt }],
    },
  });
  expect(note(project.id)).toBe("My own note");
});

test("edits, then replaces the note only on explicit acceptance", async () => {
  const project = addProject();
  const summaries = service();
  const request = {
    requestId: rid(),
    projectId: project.id,
    model: "tiny",
    evidence: [{ kind: "commit" as const, id: sha }],
  };
  const first = await summaries.propose(me, request);
  expect(await summaries.propose(me, request)).toEqual(first);
  expect(prompts).toHaveLength(1);

  const edited = summaries.edit(me, {
    requestId: rid(),
    id: first.id,
    revision: 0,
    text: "My edit",
  });
  expect(note(project.id)).toBe("My own note");
  const accept = {
    requestId: rid(),
    id: first.id,
    revision: edited.revision,
    projectRevision: project.revision,
  };
  expect(() => summaries.accept(me, { ...accept, revision: 0 })).toThrow(
    "stale",
  );
  const done = summaries.accept(me, accept);
  expect(done.project.manualNote).toBe("My edit");
  expect(done.proposal).toMatchObject({ status: "accepted", edited: true });
  expect(summaries.accept(me, accept).proposal).toEqual(done.proposal);
  expect(summaries.list(project.id)).toEqual([done.proposal]);
});

test("a note changed after review is not overwritten", async () => {
  const project = addProject();
  const summaries = service();
  const item = await summaries.propose(me, {
    requestId: rid(),
    projectId: project.id,
    model: "tiny",
    evidence: [{ kind: "commit", id: sha }],
  });
  store.request(me, "PATCH /projects/{id}", {
    requestId: rid(),
    id: project.id,
    revision: project.revision,
    changes: { manualNote: "Newer note" },
  });
  expect(() =>
    summaries.accept(me, {
      requestId: rid(),
      id: item.id,
      revision: 0,
      projectRevision: project.revision,
    }),
  ).toThrow("stale");
  expect(note(project.id)).toBe("Newer note");
  expect(summaries.get(item.id).status).toBe("proposed");
});

test("missing model, timeout and cancellation leave the note intact", async () => {
  const project = addProject();
  const input = () => ({
    requestId: rid(),
    projectId: project.id,
    model: "tiny",
    evidence: [{ kind: "commit" as const, id: sha }],
  });
  mode = "missing";
  await expect(service().propose(me, input())).rejects.toThrow("not installed");
  mode = "hang";
  await expect(service(50).propose(me, input())).rejects.toThrow("timed out");
  const stop = new AbortController();
  const pending = service().propose(me, input(), { signal: stop.signal });
  setTimeout(() => stop.abort(), 100);
  await expect(pending).rejects.toThrow("cancelled");
  expect(service().list(project.id)).toEqual([]);
  expect(note(project.id)).toBe("My own note");
});

test("refuses other projects' evidence, untrusted reads, bad refs and roles", async () => {
  const other = join(dir, "other");
  execFileSync("git", ["init", "-q", other]);
  const project = addProject();
  const stranger = addProject(other);
  const output = addRunOutput(project.id);
  const summaries = service();
  const propose = (projectId: string, evidence: unknown, actor = me) =>
    summaries.propose(actor, {
      requestId: rid(),
      projectId,
      model: "tiny",
      evidence: evidence as never,
    });
  for (const ref of [
    { kind: "diff", id: output.diff },
    { kind: "log", id: output.attempt },
  ])
    await expect(propose(stranger.id, [ref])).rejects.toMatchObject({
      code: "not_found",
    });
  for (const evidence of [
    [],
    [{ kind: "commit", id: "HEAD" }],
    [{ kind: "commit", id: "--output=/tmp/x" }],
    [{ kind: "diff", id: output.diff, text: "injected" }],
  ])
    await expect(propose(project.id, evidence)).rejects.toMatchObject({
      code: "invalid_input",
    });
  const roleId = store.snapshot().roles[0]!.id;
  await expect(
    propose(project.id, [{ kind: "commit", id: sha }], roleId),
  ).rejects.toMatchObject({ code: "denied_scope" });

  store.request(me, "PATCH /projects/{id}", {
    requestId: rid(),
    id: project.id,
    revision: project.revision,
    changes: { trust: "metadata" },
  });
  await expect(
    propose(project.id, [{ kind: "commit", id: sha }]),
  ).rejects.toMatchObject({ code: "denied_scope" });
  expect(prompts).toEqual([]);
});
