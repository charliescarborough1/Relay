import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { snapshot as snapshotSchema } from "@relay/contracts";
import { migrations } from "../bootstrap/registry.ts";
import { openStore } from "../store/index.ts";
import {
  createBackup,
  preMigrationBackup,
  pruneBackups,
  restoreBackup,
  safeUpgrade,
  verifyBackup,
} from "./index.ts";

const at = "2026-12-14T00:00:00Z";
const me = "user";
let dir: string, dbPath: string, backupsDir: string;

/** A synthetic profile with a dependency, a note, an artifact and live work. */
function seed() {
  const store = openStore(dbPath, { migrations });
  const project = store.request(me, "POST /projects", {
    requestId: "p",
    name: "Synthetic",
    source: {
      kind: "folder",
      canonicalFolder: "/synthetic/a",
      repoIdentity: null,
      available: true,
    },
  });
  store.request(me, "PATCH /projects/{id}", {
    requestId: "note",
    id: project.id,
    revision: 0,
    changes: { manualNote: "Where I left off" },
  });
  const add = (id: string, predecessors: string[]) =>
    store.request(me, "POST /projects/{id}/tasks", {
      requestId: id,
      id: project.id,
      execution: "managed",
      status: predecessors.length ? "blocked" : "ready",
      task: {
        id,
        title: id,
        owner: me,
        criteria: ["c"],
        predecessors,
        scope: [],
        outputs: [],
      },
    });
  add("first", []);
  add("second", ["first"]);
  // The kind of response the real service caches for a terminal attach.
  store.mutate(me, "attach", { requestId: "attach" }, () => ({
    ticket: "SECRET-TICKET-VALUE",
  }));
  store.mutate(me, "seed", { requestId: "seed" }, (db) => {
    const insert = (table: string, values: (string | number)[]) =>
      db
        .prepare(
          `INSERT INTO ${table} VALUES (${values.map(() => "?").join()})`,
        )
        .run(...values);
    const run = {
      id: "run",
      revision: 0,
      taskId: "first",
      execution: "managed",
      state: "running",
      attemptIds: ["attempt"],
      createdAt: at,
    };
    insert("runs", ["run", "first", 0, JSON.stringify(run)]);
    const attempt = {
      id: "attempt",
      revision: 0,
      runId: "run",
      taskId: "first",
    };
    insert("attempts", [
      "attempt",
      "run",
      "first",
      0,
      JSON.stringify({
        ...attempt,
        state: "running",
        lease: { holder: "w", expiresAt: at },
      }),
    ]);
    insert("run_claims", ["run", "attempt", "w", "running", at, at, at, at]);
    const workspace = {
      id: "ws",
      revision: 0,
      projectId: project.id,
      baseCommit: "base",
      branch: "b",
      path: join(dir, "missing-worktree"),
      writerLease: { holder: "w", expiresAt: at },
    };
    insert("workspaces", ["ws", project.id, 0, JSON.stringify(workspace)]);
    const artifact = {
      id: "art",
      workspaceId: "ws",
      attemptId: "attempt",
      kind: "diff",
      contentHash: "stored-hash",
      result: "+ synthetic line",
      retainUntil: null,
    };
    insert("artifacts", ["art", "ws", "attempt", JSON.stringify(artifact)]);
    return null;
  });
  store.close();
}

function rows(path: string, sql: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}
const bodies = (path: string, table: string) =>
  rows(path, `SELECT body FROM ${table} ORDER BY rowid`).map((r) =>
    JSON.parse(String(r.body)),
  );
const mode = (path: string) => statSync(path).mode & 0o777;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-maintenance-"));
  dbPath = join(dir, "relay.sqlite");
  backupsDir = join(dir, "backups");
  seed();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("backs up a live database privately, without cached credentials", () => {
  const writer = openStore(dbPath, { migrations });
  const { path, manifest } = createBackup({ dbPath, backupsDir });
  writer.close();
  expect(verifyBackup(path)).toEqual(manifest);
  expect(manifest).toMatchObject({
    userVersion: migrations.length,
    tables: { projects: 1, tasks: 2, task_dependencies: 1, requests: 0 },
    artifacts: [{ id: "art" }],
  });
  expect(mode(path)).toBe(0o700);
  expect(readdirSync(path).sort()).toEqual([
    "manifest.json",
    "relay.sqlite",
    "worktrees.json",
  ]);
  for (const file of readdirSync(path)) {
    expect(mode(join(path, file))).toBe(0o600);
    expect(readFileSync(join(path, file)).includes("SECRET-TICKET")).toBe(
      false,
    );
  }
  expect(
    JSON.parse(readFileSync(join(path, "worktrees.json"), "utf8")),
  ).toMatchObject([{ workspaceId: "ws", exists: false }]);
  // The live database keeps its own cache.
  expect(rows(dbPath, "SELECT * FROM requests").length).toBeGreaterThan(0);
});

test("restores records and hashes into an empty profile with no live work", () => {
  const { path } = createBackup({ dbPath, backupsDir });
  const target = join(dir, "restored");
  mkdirSync(target);
  const restored = restoreBackup({ bundle: path, targetDir: target });
  for (const table of ["projects", "artifacts"])
    expect(bodies(restored.dbPath, table)).toEqual(bodies(dbPath, table));
  expect(bodies(restored.dbPath, "projects")[0].manualNote).toBe(
    "Where I left off",
  );
  expect(rows(restored.dbPath, "SELECT * FROM task_dependencies")).toEqual(
    rows(dbPath, "SELECT * FROM task_dependencies"),
  );
  expect(bodies(restored.dbPath, "runs")[0].state).toBe("interrupted");
  expect(bodies(restored.dbPath, "attempts")[0]).toMatchObject({
    state: "interrupted",
    lease: null,
  });
  expect(bodies(restored.dbPath, "workspaces")[0].writerLease).toBeNull();
  expect(rows(restored.dbPath, "SELECT * FROM run_claims")).toEqual([]);
  expect(mode(target)).toBe(0o700);
  expect(mode(restored.dbPath)).toBe(0o600);
  const store = openStore(restored.dbPath, { migrations });
  expect(
    snapshotSchema.shape.tasks.parse(bodies(restored.dbPath, "tasks")),
  ).toHaveLength(2);
  store.close();
});

test("never restores over existing data", () => {
  const { path } = createBackup({ dbPath, backupsDir });
  const before = readFileSync(dbPath);
  expect(() => restoreBackup({ bundle: path, targetDir: dir })).toThrow(
    "empty directory",
  );
  const other = join(dir, "other");
  mkdirSync(other);
  writeFileSync(join(other, ".hidden"), "keep");
  for (const targetDir of [other, dbPath])
    expect(() => restoreBackup({ bundle: path, targetDir })).toThrow(
      "empty directory",
    );
  expect(readFileSync(dbPath)).toEqual(before);
  expect(readdirSync(other)).toEqual([".hidden"]);
});

test("rejects a damaged or newer bundle and leaves no target behind", () => {
  const { path } = createBackup({ dbPath, backupsDir });
  const target = join(dir, "restored");
  expect(() =>
    restoreBackup({ bundle: path, targetDir: target, maxVersion: 1 }),
  ).toThrow("newer build");
  writeFileSync(join(path, "worktrees.json"), "[]");
  expect(() => restoreBackup({ bundle: path, targetDir: target })).toThrow(
    "does not match",
  );
  expect(readdirSync(dir).filter((n) => n.startsWith("restored"))).toEqual([]);
});

test("keeps the newest bundles and ignores what it did not write", () => {
  const made = [1, 2, 3].map(
    (day) =>
      createBackup({
        dbPath,
        backupsDir,
        now: () => Date.UTC(2026, 11, day),
      }).path,
  );
  mkdirSync(join(backupsDir, "relay-backup-mine"));
  expect(() => pruneBackups({ backupsDir, keepCount: 0 })).toThrow();
  expect(pruneBackups({ backupsDir, keepCount: 2 })).toEqual([made[0]]);
  expect(readdirSync(backupsDir)).toHaveLength(3);
});

const next = migrations.length + 1;

test("a failed upgrade leaves the previous version and data intact", () => {
  const contents = () =>
    JSON.stringify([
      rows(dbPath, "PRAGMA user_version"),
      rows(dbPath, "SELECT sql FROM sqlite_master ORDER BY name"),
      bodies(dbPath, "projects"),
      bodies(dbPath, "tasks"),
    ]);
  const before = contents();
  const broken = [
    ...migrations,
    {
      version: next,
      up: (run: (sql: string) => void) => {
        run("DELETE FROM task_dependencies");
        run("CREATE TABLE half_done (x)");
        throw Error("boom");
      },
    },
  ];
  expect(() => safeUpgrade({ dbPath, backupsDir, migrations: broken })).toThrow(
    /data is unchanged.*boom/,
  );
  expect(contents()).toBe(before);
  expect(rows(dbPath, "SELECT * FROM task_dependencies")).toHaveLength(1);
  const [bundle] = readdirSync(backupsDir);
  expect(readdirSync(backupsDir)).toHaveLength(1);
  expect(verifyBackup(join(backupsDir, bundle!)).userVersion).toBe(
    migrations.length,
  );
});

test("backs up before a working upgrade, and only when one is due", () => {
  expect(preMigrationBackup({ dbPath, backupsDir, migrations })).toBeNull();
  const added = [
    ...migrations,
    {
      version: next,
      up: (run: (sql: string) => void) => run("CREATE TABLE extra (x)"),
    },
  ];
  const { backup } = safeUpgrade({ dbPath, backupsDir, migrations: added });
  expect(verifyBackup(backup!).reason).toBe("pre-migration");
  expect(rows(dbPath, "PRAGMA user_version")[0]!.user_version).toBe(next);
});
