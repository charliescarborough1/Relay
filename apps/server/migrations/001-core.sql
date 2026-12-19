-- Relay core schema. Each record table keeps the validated contract record in
-- `body`; the other columns exist for keys, constraints and queries, and CHECKs
-- stop them drifting from the body. Terminal bytes are never stored.

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision)
) STRICT;
CREATE UNIQUE INDEX projects_folder ON projects (json_extract(body, '$.source.canonicalFolder'))
  WHERE json_extract(body, '$.source.canonicalFolder') IS NOT NULL;

CREATE TABLE roles (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  revision INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision
    AND json_extract(body, '$.projectId') IS project_id),
  UNIQUE (project_id, id)
) STRICT;

CREATE TABLE role_versions (
  version_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles (id),
  body TEXT NOT NULL CHECK (json_extract(body, '$.versionId') IS version_id AND json_extract(body, '$.id') IS role_id)
) STRICT;
CREATE TRIGGER role_versions_no_update BEFORE UPDATE ON role_versions
  BEGIN SELECT RAISE(ABORT, 'role versions are immutable'); END;
CREATE TRIGGER role_versions_no_delete BEFORE DELETE ON role_versions
  BEGIN SELECT RAISE(ABORT, 'role versions are immutable'); END;

CREATE TABLE plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  revision INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision
    AND json_extract(body, '$.projectId') IS project_id),
  UNIQUE (project_id, id)
) STRICT;

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  plan_id TEXT,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','blocked','ready','running','waiting','review','accepted','cancelled')),
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision
    AND json_extract(body, '$.projectId') IS project_id AND json_extract(body, '$.status') IS status
    AND json_extract(body, '$.planId') IS plan_id),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, plan_id) REFERENCES plans (project_id, id)
) STRICT;
CREATE INDEX tasks_project ON tasks (project_id, status);

-- Composite keys keep every edge inside one project. Cycles are rejected by the
-- repository inside the same write transaction.
CREATE TABLE task_dependencies (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  predecessor_id TEXT NOT NULL,
  PRIMARY KEY (task_id, predecessor_id),
  CHECK (task_id <> predecessor_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks (project_id, id),
  FOREIGN KEY (project_id, predecessor_id) REFERENCES tasks (project_id, id)
) STRICT;
CREATE INDEX task_dependencies_predecessor ON task_dependencies (project_id, predecessor_id);

CREATE TABLE task_reviews (
  task_id TEXT NOT NULL REFERENCES tasks (id),
  revision INTEGER NOT NULL,
  actor TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('accept','changes')),
  evidence TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (task_id, revision)
) STRICT;

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.taskId') IS task_id)
) STRICT;
CREATE INDEX messages_task ON messages (task_id);

-- Reserved for the run, scheduler, terminal and workspace jobs.
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  revision INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision
    AND json_extract(body, '$.taskId') IS task_id),
  UNIQUE (task_id, id)
) STRICT;

CREATE TABLE attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision
    AND json_extract(body, '$.runId') IS run_id AND json_extract(body, '$.taskId') IS task_id),
  FOREIGN KEY (task_id, run_id) REFERENCES runs (task_id, id)
) STRICT;
CREATE INDEX attempts_run ON attempts (task_id, run_id);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  revision INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision
    AND json_extract(body, '$.projectId') IS project_id)
) STRICT;

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id),
  attempt_id TEXT NOT NULL REFERENCES attempts (id),
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.workspaceId') IS workspace_id
    AND json_extract(body, '$.attemptId') IS attempt_id)
) STRICT;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision
    AND json_extract(body, '$.projectId') IS project_id AND json_extract(body, '$.roleId') IS role_id),
  FOREIGN KEY (project_id, role_id) REFERENCES roles (project_id, id)
) STRICT;

CREATE TABLE layouts (
  project_id TEXT PRIMARY KEY REFERENCES projects (id),
  revision INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (json_extract(body, '$.projectId') IS project_id AND json_extract(body, '$.revision') IS revision)
) STRICT;

CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  attempt_id TEXT NOT NULL REFERENCES attempts (id),
  revision INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (json_extract(body, '$.id') IS id AND json_extract(body, '$.revision') IS revision
    AND json_extract(body, '$.projectId') IS project_id AND json_extract(body, '$.attemptId') IS attempt_id)
) STRICT;
CREATE INDEX decisions_project ON decisions (project_id);

-- Composer drafts: one per project, not activity, so they emit no event.
CREATE TABLE drafts (
  project_id TEXT PRIMARY KEY REFERENCES projects (id),
  revision INTEGER NOT NULL,
  body TEXT NOT NULL,
  route TEXT NOT NULL
) STRICT;

-- AUTOINCREMENT: a sequence number is never reused, even after pruning.
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (id),
  body TEXT NOT NULL
) STRICT;

CREATE TABLE event_retention (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  retired INTEGER NOT NULL
) STRICT;
INSERT INTO event_retention VALUES (1, 0);

CREATE TABLE requests (
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  response TEXT NOT NULL,
  PRIMARY KEY (actor, request_id)
) STRICT;
