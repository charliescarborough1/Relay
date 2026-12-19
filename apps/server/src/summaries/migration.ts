import type { Migration } from "../bootstrap/migrations.ts";

/** The lead registers this after `queueMigration` and owns its final number. */
export const summaryMigration: Migration = {
  version: 3,
  up: (execute) =>
    execute(`
      CREATE TABLE project_summaries (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects (id),
        revision INTEGER NOT NULL,
        actor TEXT NOT NULL,
        request_id TEXT NOT NULL,
        body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision
          AND json_extract(body, '$.projectId') IS project_id),
        UNIQUE (actor, request_id)
      ) STRICT;
      CREATE INDEX project_summaries_project ON project_summaries (project_id);
    `),
};
