import { readFileSync } from "node:fs";
import type { Migration } from "../bootstrap/migrations.ts";

export const queueMigration: Migration = {
  version: 2,
  up: (execute) =>
    execute(
      readFileSync(
        new URL("../../migrations/002-queue.sql", import.meta.url),
        "utf8",
      ),
    ),
};
