import { chmodSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ordered, type Migration } from "../bootstrap/migrations.ts";

export const coreMigration: Migration = {
  version: 1,
  up: (execute) =>
    execute(
      readFileSync(
        new URL("../../migrations/001-core.sql", import.meta.url),
        "utf8",
      ),
    ),
};

export function transaction<T>(
  db: DatabaseSync,
  work: () => T,
  mode: "IMMEDIATE" | "DEFERRED" = "IMMEDIATE",
): T {
  db.exec("BEGIN " + mode);
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function openDatabase(
  path: string,
  entries: readonly Migration[] = [coreMigration],
) {
  const list = ordered(entries);
  const db = new DatabaseSync(path, {
    timeout: 5000,
    enableForeignKeyConstraints: true,
  });
  try {
    if (path !== ":memory:") chmodSync(path, 0o600);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    transaction(db, () => {
      const current = Number(
        db.prepare("PRAGMA user_version").get()!.user_version,
      );
      if (current > list.length)
        throw Error(`Database version ${current} is newer than this build`);
      for (const migration of list.slice(current)) {
        migration.up((sql) => db.exec(sql));
        db.exec(`PRAGMA user_version = ${migration.version}`);
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
