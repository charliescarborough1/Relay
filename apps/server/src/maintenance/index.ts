import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Migration } from "../bootstrap/migrations.ts";
import { openDatabase, transaction } from "../store/database.ts";
import { inspectWorktreeState } from "../workspaces/git.ts";

export const DATABASE_FILE = "relay.sqlite";
const MANIFEST_FILE = "manifest.json";
const WORKTREES_FILE = "worktrees.json";
const BUNDLE_PREFIX = "relay-backup-";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.int().nonnegative();
const fileEntry = z.strictObject({ sha256: hash, bytes: count });

export const manifestSchema = z.strictObject({
  format: z.literal(1),
  createdAt: z.iso.datetime(),
  reason: z.enum(["manual", "pre-migration"]),
  userVersion: count,
  tables: z.record(z.string().regex(/^[a-z_]+$/), count),
  files: z.strictObject({
    [DATABASE_FILE]: fileEntry,
    [WORKTREES_FILE]: fileEntry,
  }),
  artifacts: z.array(z.strictObject({ id: z.string(), sha256: hash })),
});
export type Manifest = z.infer<typeof manifestSchema>;

const sha256 = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

function readDatabase<T>(path: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const userVersion = (db: DatabaseSync) =>
  Number(db.prepare("PRAGMA user_version").get()!.user_version);

function checkIntegrity(db: DatabaseSync) {
  const rows = db.prepare("PRAGMA integrity_check").all();
  if (rows.length !== 1 || rows[0]!.integrity_check !== "ok")
    throw Error("Database failed its integrity check");
  if (db.prepare("PRAGMA foreign_key_check").all().length)
    throw Error("Database has broken references");
}

function tableNames(db: DatabaseSync): string[] {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => String(row.name));
}

const tableCounts = (db: DatabaseSync) =>
  Object.fromEntries(
    tableNames(db).map((name) => [
      name,
      Number(db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get()!.n),
    ]),
  );

function artifactHashes(db: DatabaseSync): Manifest["artifacts"] {
  if (!tableNames(db).includes("artifacts")) return [];
  return db
    .prepare("SELECT id, body FROM artifacts ORDER BY id")
    .all()
    .map((row) => ({
      id: String(row.id),
      sha256: sha256(String(JSON.parse(String(row.body)).result)),
    }));
}

/** `VACUUM INTO` reads one consistent state, even while the service writes. */
function copyDatabase(from: string, to: string) {
  readDatabase(from, (db) => db.prepare("VACUUM INTO ?").run(to));
  chmodSync(to, 0o600);
}

/**
 * The `requests` idempotency cache holds whole responses, including terminal
 * attach tickets, so it never leaves the live database. VACUUM afterwards so
 * the deleted bytes are not left in free pages.
 */
function scrub(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON");
    if (tableNames(db).includes("requests")) db.exec("DELETE FROM requests");
    db.exec("VACUUM");
  } finally {
    db.close();
  }
}

/** Read-only: records where work lives. Worktree files are not copied. */
function inventory(db: DatabaseSync) {
  if (!tableNames(db).includes("workspaces")) return [];
  return db
    .prepare("SELECT body FROM workspaces ORDER BY id")
    .all()
    .map((row) => {
      const item = JSON.parse(String(row.body));
      const state = inspectWorktreeState(item.path, item.baseCommit);
      return {
        workspaceId: String(item.id),
        projectId: String(item.projectId),
        path: String(item.path),
        branch: String(item.branch),
        baseCommit: String(item.baseCommit),
        exists: state.exists,
        dirty: state.dirty,
        dirtyFiles: state.dirtyFiles,
        commitsAhead: state.commitsAhead,
      };
    });
}

function writePrivate(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
}

const describeFile = (path: string) => {
  const data = readFileSync(path);
  return { sha256: sha256(data), bytes: data.length };
};

export function createBackup({
  dbPath,
  backupsDir,
  reason = "manual",
  now = Date.now,
}: {
  dbPath: string;
  backupsDir: string;
  reason?: Manifest["reason"];
  now?: () => number;
}): { path: string; manifest: Manifest } {
  if (!existsSync(dbPath)) throw Error(`No database at ${dbPath}`);
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const createdAt = new Date(now()).toISOString();
  const name = `${BUNDLE_PREFIX}${createdAt.replace(/[-:.]/g, "")}-${randomBytes(4).toString("hex")}`;
  const path = join(backupsDir, name);
  // Built under another name, so a crash never leaves a half bundle in use.
  const partial = join(backupsDir, `.partial-${name}`);
  mkdirSync(partial, { mode: 0o700 });
  try {
    const database = join(partial, DATABASE_FILE);
    copyDatabase(dbPath, database);
    scrub(database);
    const facts = readDatabase(database, (db) => {
      checkIntegrity(db);
      return {
        userVersion: userVersion(db),
        tables: tableCounts(db),
        artifacts: artifactHashes(db),
        worktrees: inventory(db),
      };
    });
    const { worktrees, ...contents } = facts;
    writePrivate(join(partial, WORKTREES_FILE), worktrees);
    const manifest = manifestSchema.parse({
      format: 1,
      createdAt,
      reason,
      ...contents,
      files: {
        [DATABASE_FILE]: describeFile(database),
        [WORKTREES_FILE]: describeFile(join(partial, WORKTREES_FILE)),
      },
    });
    writePrivate(join(partial, MANIFEST_FILE), manifest);
    renameSync(partial, path);
    return { path, manifest };
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

function readManifest(bundle: string): Manifest {
  return manifestSchema.parse(
    JSON.parse(readFileSync(join(bundle, MANIFEST_FILE), "utf8")),
  );
}

function checkDatabase(path: string, manifest: Manifest) {
  readDatabase(path, (db) => {
    checkIntegrity(db);
    if (userVersion(db) !== manifest.userVersion)
      throw Error("Schema version does not match the manifest");
    const same = (a: unknown, b: unknown) =>
      JSON.stringify(a) === JSON.stringify(b);
    const sorted = (value: Record<string, number>) =>
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    if (!same(sorted(tableCounts(db)), sorted(manifest.tables)))
      throw Error("Table counts do not match the manifest");
    if (!same(artifactHashes(db), manifest.artifacts))
      throw Error("Artifact hashes do not match the manifest");
  });
}

/** Detects damage. It cannot prove who wrote the bundle. */
export function verifyBackup(bundle: string): Manifest {
  const manifest = readManifest(bundle);
  for (const [name, expected] of Object.entries(manifest.files)) {
    const path = join(bundle, name);
    if (!lstatSync(path).isFile()) throw Error(`${name} is not a regular file`);
    const actual = describeFile(path);
    if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes)
      throw Error(`${name} does not match the manifest`);
  }
  checkDatabase(join(bundle, DATABASE_FILE), manifest);
  return manifest;
}

const LIVE = new Set(["queued", "starting", "running", "waiting", "stopping"]);

/** A restored profile must not adopt, claim or resume the original's work. */
function stopLiveWork(path: string) {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    const tables = tableNames(db);
    const rewrite = (
      table: string,
      change: (item: any) => boolean,
      status = false,
    ) => {
      if (!tables.includes(table)) return;
      for (const row of db.prepare(`SELECT id, body FROM ${table}`).all()) {
        const item = JSON.parse(String(row.body));
        if (!change(item)) continue;
        item.revision += 1;
        db.prepare(
          `UPDATE ${table} SET revision = ?, body = ?${status ? ", status = ?" : ""} WHERE id = ?`,
        ).run(
          item.revision,
          JSON.stringify(item),
          ...(status ? [item.status] : []),
          String(row.id),
        );
      }
    };
    const interrupt = (item: any) => {
      if (!LIVE.has(item.state)) return false;
      item.state = "interrupted";
      if ("lease" in item) item.lease = null;
      return true;
    };
    transaction(db, () => {
      if (tables.includes("run_claims")) db.exec("DELETE FROM run_claims");
      for (const table of ["runs", "attempts", "sessions"])
        rewrite(table, interrupt);
      rewrite(
        "tasks",
        (item) => {
          if (!["running", "waiting"].includes(item.status)) return false;
          item.status = "blocked";
          return true;
        },
        true,
      );
      rewrite("plans", (item) => {
        if (!["approved", "running"].includes(item.status)) return false;
        item.status = "paused";
        return true;
      });
      rewrite("workspaces", (item) => {
        if (!item.writerLease) return false;
        item.writerLease = null;
        return true;
      });
    });
  } finally {
    db.close();
  }
}

const occupied = (path: string) => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return !!stat && (!stat.isDirectory() || readdirSync(path).length > 0);
};

/**
 * Restores into a new or empty directory and starts nothing. `maxVersion` is
 * the newest schema the installed build understands.
 */
export function restoreBackup({
  bundle,
  targetDir,
  maxVersion,
}: {
  bundle: string;
  targetDir: string;
  maxVersion?: number;
}): { dbPath: string; manifest: Manifest } {
  const target = resolve(targetDir);
  if (occupied(target))
    throw Error(
      `Restore needs an empty directory; ${target} is not. Nothing changed.`,
    );
  const manifest = verifyBackup(bundle);
  if (maxVersion !== undefined && manifest.userVersion > maxVersion)
    throw Error("Backup comes from a newer build of Relay");

  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(`${target}.restoring-`);
  try {
    const database = join(staging, DATABASE_FILE);
    copyFileSync(
      join(bundle, DATABASE_FILE),
      database,
      constants.COPYFILE_EXCL,
    );
    chmodSync(database, 0o600);
    // Check the bytes we copied, not only the ones we read a moment ago.
    if (describeFile(database).sha256 !== manifest.files[DATABASE_FILE].sha256)
      throw Error("Database changed while it was being restored");
    stopLiveWork(database);
    const { run_claims: _, ...tables } = manifest.tables;
    checkDatabase(database, {
      ...manifest,
      tables: {
        ...tables,
        ...("run_claims" in manifest.tables ? { run_claims: 0 } : {}),
      },
    });
    copyFileSync(join(bundle, WORKTREES_FILE), join(staging, WORKTREES_FILE));
    chmodSync(join(staging, WORKTREES_FILE), 0o600);
    // Replaces an empty directory only; the OS rejects a non-empty one.
    renameSync(staging, target);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return { dbPath: join(target, DATABASE_FILE), manifest };
}

/** Keeps the newest `keepCount` bundles. Touches nothing it did not write. */
export function pruneBackups({
  backupsDir,
  keepCount,
}: {
  backupsDir: string;
  keepCount: number;
}): string[] {
  if (!Number.isSafeInteger(keepCount) || keepCount < 1)
    throw Error("keepCount must be a whole number of at least 1");
  if (!existsSync(backupsDir)) return [];
  const bundles = readdirSync(backupsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(BUNDLE_PREFIX))
    .flatMap((e) => {
      const path = join(backupsDir, e.name);
      try {
        return [{ path, createdAt: readManifest(path).createdAt }];
      } catch {
        return []; // Unreadable: leave it for the user to inspect.
      }
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return bundles.slice(keepCount).map(({ path }) => {
    rmSync(path, { recursive: true });
    return path;
  });
}

/** Backs up only when an existing database is about to change schema. */
export function preMigrationBackup({
  dbPath,
  backupsDir,
  migrations,
  now,
}: {
  dbPath: string;
  backupsDir: string;
  migrations: readonly Migration[];
  now?: () => number;
}) {
  if (!existsSync(dbPath)) return null;
  const version = readDatabase(dbPath, userVersion);
  if (version === 0 || version >= migrations.length) return null;
  return createBackup({ dbPath, backupsDir, reason: "pre-migration", now });
}

/**
 * Run with the service stopped, before it opens the store. Migrations are
 * rehearsed on a copy first; the real run is a single transaction, so a
 * failure in either leaves the original data as it was.
 */
export function safeUpgrade(options: {
  dbPath: string;
  backupsDir: string;
  migrations: readonly Migration[];
  now?: () => number;
}): { backup: string | null } {
  const { dbPath, migrations } = options;
  const upgrade = (path: string) => {
    const db = openDatabase(path, migrations);
    try {
      checkIntegrity(db);
    } finally {
      db.close();
    }
  };
  const backup = preMigrationBackup(options)?.path ?? null;
  if (backup) {
    const scratch = mkdtempSync(join(options.backupsDir, ".trial-"));
    try {
      const trial = join(scratch, DATABASE_FILE);
      copyDatabase(dbPath, trial);
      upgrade(trial);
    } catch (error) {
      throw Error(
        `Upgrade failed; data is unchanged. Backup: ${backup}. ${error instanceof Error ? error.message : ""}`,
        { cause: error },
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  upgrade(dbPath);
  return { backup };
}
