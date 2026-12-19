/**
 * npx tsx scripts/maintenance/restore.ts --bundle dir --into emptyDir
 * Writes a new profile. It never overwrites one and starts no work.
 */
import { parseArgs } from "node:util";
import { migrations } from "../../apps/server/src/bootstrap/registry.ts";
import { restoreBackup } from "../../apps/server/src/maintenance/index.ts";

const { values } = parseArgs({
  options: { bundle: { type: "string" }, into: { type: "string" } },
});
if (!values.bundle || !values.into)
  throw Error("Usage: restore.ts --bundle <backup dir> --into <empty dir>");

const { dbPath, manifest } = restoreBackup({
  bundle: values.bundle,
  targetDir: values.into,
  maxVersion: migrations.length,
});
console.log("Restored", dbPath, "from backup of", manifest.createdAt);
console.log(
  "Interrupted runs stay stopped. See worktrees.json for work to check.",
);
