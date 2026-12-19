/**
 * npx tsx scripts/maintenance/backup.ts [--db file] [--out dir] [--keep n]
 * Safe to run while Relay is running.
 */
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  createBackup,
  DATABASE_FILE,
  pruneBackups,
} from "../../apps/server/src/maintenance/index.ts";

const { values } = parseArgs({
  options: {
    db: { type: "string" },
    out: { type: "string" },
    keep: { type: "string" },
  },
});
const dbPath =
  values.db ??
  join(homedir(), "Library", "Application Support", "Relay", DATABASE_FILE);
const backupsDir = values.out ?? join(dirname(dbPath), "backups");
const keepCount = values.keep === undefined ? null : Number(values.keep);
// Reject a bad value before doing any work.
if (keepCount !== null && (!Number.isSafeInteger(keepCount) || keepCount < 1))
  throw Error("--keep must be a whole number of at least 1");

const { path, manifest } = createBackup({ dbPath, backupsDir });
console.log("Backup written to", path);
console.log(
  `Schema ${manifest.userVersion}, ${manifest.tables.projects ?? 0} projects, ${manifest.artifacts.length} artifacts`,
);
console.log("Project files and worktrees are not included.");
if (keepCount !== null)
  for (const removed of pruneBackups({ backupsDir, keepCount }))
    console.log("Removed old backup", removed);
