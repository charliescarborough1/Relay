import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import * as contracts from "@relay/contracts";
import type { Event, Input, Output, Route, Transport } from "@relay/contracts";
import type { Migration } from "../bootstrap/registry.ts";
import { openDatabase, transaction } from "./database.ts";
import { fail, StoreError } from "./errors.ts";
import { bySummaryPriority, summarize } from "./projections.ts";

type Project = z.infer<typeof contracts.project>;
type Role = z.infer<typeof contracts.role>;
type Task = z.infer<typeof contracts.task>;
type Plan = z.infer<typeof contracts.plan>;
type Attempt = z.infer<typeof contracts.attempt>;
type Decision = z.infer<typeof contracts.decision>;

export type Emit = (
  type: Event["type"],
  projectId: string,
  summary: string,
  extra?: {
    taskId?: string;
    attemptId?: string;
    decisionId?: string;
    recordId?: string;
    author?: string;
    audience?: string;
    /** Counts as project activity (moves lastMeaningfulEvent). */
    activity?: boolean;
  },
) => number;

export type Draft = z.infer<typeof contracts.draft>;
const draftInput = contracts.draft.extend({ requestId: contracts.id });
const decisionInput = z.strictObject({
  requestId: contracts.id,
  id: contracts.id,
  attemptId: contracts.id,
  actionDigest: contracts.id,
  scope: z.array(contracts.id),
  expiresAt: contracts.time,
});

function stable(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) fail("invalid_input", z.prettifyError(result.error));
  return result.data;
}

function current(record: { revision: number }, revision: number) {
  if (record.revision !== revision)
    fail("stale_state", `Revision ${revision} is stale`);
}

export function openStore(
  path: string,
  options: { now?: () => number; migrations?: readonly Migration[] } = {},
) {
  return new Store(openDatabase(path, options.migrations), options.now);
}

/**
 * Repository over one SQLite connection. Calls are synchronous, so writes from
 * one process are serialised; BEGIN IMMEDIATE covers other connections.
 * `actor` must come from the authenticated session, never from a request body.
 */
export class Store {
  #listeners = new Set<() => void>();

  constructor(
    private db: DatabaseSync,
    private now: () => number = Date.now,
  ) {}

  close() {
    this.#listeners.clear();
    this.db.close();
  }

  // ---- low level -------------------------------------------------------

  #all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db
      .prepare(sql)
      .all(...args)
      .map((row) => JSON.parse(row.body as string) as T);
  }

  #find<T>(table: string, id: string): T | undefined {
    return this.#all<T>(`SELECT body FROM ${table} WHERE id = ?`, id)[0];
  }

  #get<T>(table: "projects" | "roles" | "tasks" | "decisions", id: string): T {
    return (
      this.#find<T>(table, id) ??
      fail("not_found", `No such ${table.slice(0, -1)}`)
    );
  }

  #unused(table: string, id: string) {
    if (this.#find(table, id)) fail("invalid_input", "ID already exists");
  }

  /**
   * The one write path: idempotency, transaction and events. Later jobs
   * (plans, runs, sessions) should write through it.
   * A repeated (actor, requestId) returns the first response and writes
   * nothing; reusing it for different input is rejected.
   */
  mutate<T>(
    actor: string,
    operation: string,
    input: { requestId: string },
    work: (db: DatabaseSync, emit: Emit) => T,
  ): T {
    if (!actor.trim()) fail("denied_scope", "No authenticated actor");
    const hash = createHash("sha256").update(stable(input)).digest("hex");
    let wrote = false;
    let result: T;
    try {
      result = transaction(this.db, () => {
        const seen = this.db
          .prepare(
            "SELECT operation, input_hash, response FROM requests WHERE actor = ? AND request_id = ?",
          )
          .get(actor, input.requestId);
        if (seen) {
          if (seen.operation !== operation || seen.input_hash !== hash)
            fail("invalid_input", "Request ID reused for a different request");
          return JSON.parse(seen.response as string) as T;
        }
        const output = work(this.db, (...args) => this.#emit(...args));
        this.db
          .prepare("INSERT INTO requests VALUES (?, ?, ?, ?, ?)")
          .run(actor, input.requestId, operation, hash, JSON.stringify(output));
        wrote = true;
        return output;
      });
    } catch (error) {
      if (
        error instanceof Error &&
        "errcode" in error &&
        (Number(error.errcode) & 0xff) === 19 // SQLITE_CONSTRAINT
      )
        throw new StoreError("invalid_input", "Conflicts with stored data");
      throw error;
    }
    if (wrote) for (const listener of [...this.#listeners]) listener();
    return result;
  }

  #emit: Emit = (type, projectId, summary, extra = {}) => {
    const { activity, taskId, attemptId, ...data } = extra;
    const seq = this.cursor() + 1;
    const item = contracts.event.parse({
      v: 1,
      seq,
      type,
      projectId,
      taskId,
      attemptId,
      at: new Date(this.now()).toISOString(),
      data: { summary, ...data },
    });
    this.db
      .prepare("INSERT INTO events (seq, project_id, body) VALUES (?, ?, ?)")
      .run(seq, projectId, JSON.stringify(item));
    if (activity)
      this.db
        .prepare(
          "UPDATE projects SET body = json_set(body, '$.lastMeaningfulEvent', ?) WHERE id = ?",
        )
        .run(seq, projectId);
    return seq;
  };

  // ---- events ----------------------------------------------------------

  cursor(): number {
    const row = this.db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'")
      .get();
    return Number(row?.seq ?? 0);
  }

  eventsAfter(after: number): Event[] {
    const retired = Number(
      this.db.prepare("SELECT retired FROM event_retention").get()!.retired,
    );
    if (!Number.isSafeInteger(after) || after < 0)
      fail("invalid_input", "Bad cursor");
    if (after < retired || after > this.cursor())
      fail("cursor_expired", "Reload the snapshot");
    return this.#all<Event>(
      "SELECT body FROM events WHERE seq > ? ORDER BY seq",
      after,
    );
  }

  /** Drops events up to `through`; older cursors then get cursor_expired. */
  pruneEvents(through: number) {
    transaction(this.db, () => {
      const limit = Math.min(through, this.cursor());
      this.db.prepare("DELETE FROM events WHERE seq <= ?").run(limit);
      this.db
        .prepare("UPDATE event_retention SET retired = max(retired, ?)")
        .run(limit);
    });
  }

  /** Delivers each event after `after` once, in order: backlog, then live. */
  subscribe(after: number, receive: (item: Event) => void) {
    let last = after;
    let busy = false;
    const pump = () => {
      if (busy) return; // a write made inside receive is picked up by the loop
      busy = true;
      try {
        let batch: Event[];
        while ((batch = this.eventsAfter(last)).length)
          for (const item of batch) {
            if (!this.#listeners.has(pump)) return;
            receive(item);
            last = item.seq;
          }
      } catch {
        // A broken or retired subscriber must not fail the committed write.
        this.#listeners.delete(pump);
      } finally {
        busy = false;
      }
    };
    this.eventsAfter(after); // surfaces cursor errors to the caller
    this.#listeners.add(pump);
    pump();
    return () => void this.#listeners.delete(pump);
  }

  // ---- reads -----------------------------------------------------------

  snapshot() {
    return transaction(
      this.db,
      () => {
        const table = (name: string) =>
          this.#all(`SELECT body FROM ${name} ORDER BY rowid`);
        return contracts.snapshot.parse({
          cursor: this.cursor(),
          projects: table("projects"),
          roles: table("roles"),
          plans: table("plans"),
          tasks: table("tasks"),
          runs: table("runs"),
          attempts: table("attempts"),
          sessions: table("sessions"),
          layouts: table("layouts"),
          decisions: table("decisions"),
          workspaces: table("workspaces"),
          artifacts: table("artifacts"),
          messages: table("messages"),
        });
      },
      "DEFERRED",
    );
  }

  summaries() {
    const all = this.snapshot();
    const taskProject = new Map(all.tasks.map((t) => [t.id, t.projectId]));
    return all.projects
      .map((project) =>
        summarize(
          {
            project,
            tasks: all.tasks.filter((t) => t.projectId === project.id),
            plans: all.plans.filter((p) => p.projectId === project.id),
            decisions: all.decisions.filter((d) => d.projectId === project.id),
            attempts: all.attempts.filter(
              (a) => taskProject.get(a.taskId) === project.id,
            ),
          },
          this.now(),
        ),
      )
      .sort(bySummaryPriority);
  }

  roleVersions(roleId: string) {
    return this.#all<unknown>(
      "SELECT body FROM role_versions WHERE role_id = ? ORDER BY rowid",
      roleId,
    ).map((v) => contracts.roleVersion.parse(v));
  }

  // ---- drafts and decisions --------------------

  getDraft(projectId: string): Draft {
    this.#get("projects", projectId);
    const row = this.db
      .prepare("SELECT revision, body, route FROM drafts WHERE project_id = ?")
      .get(projectId);
    return row
      ? {
          projectId,
          revision: Number(row.revision),
          body: String(row.body),
          route: String(row.route),
        }
      : { projectId, revision: 0, body: "", route: "auto" };
  }

  /** `route` is "auto" (delegate to lead) or "you" or a role of this project. */
  saveDraft(actor: string, raw: z.input<typeof draftInput>): Draft {
    const input = parse(draftInput, raw);
    return this.mutate(actor, "saveDraft", input, (db) => {
      current(this.getDraft(input.projectId), input.revision);
      if (
        input.route !== "auto" &&
        input.route !== "you" &&
        this.#find<Role>("roles", input.route)?.projectId !== input.projectId
      )
        fail("denied_scope", "Role belongs to another project");
      const draft = {
        projectId: input.projectId,
        revision: input.revision + 1,
        body: input.body,
        route: input.route,
      };
      db.prepare(
        `INSERT INTO drafts VALUES (?, ?, ?, ?) ON CONFLICT (project_id)
         DO UPDATE SET revision = excluded.revision, body = excluded.body, route = excluded.route`,
      ).run(draft.projectId, draft.revision, draft.body, draft.route);
      return draft;
    });
  }

  /** For the run service: record a question an attempt needs answered. */
  requestDecision(actor: string, raw: z.input<typeof decisionInput>): Decision {
    const input = parse(decisionInput, raw);
    return this.mutate(actor, "requestDecision", input, (db, emit) => {
      const { requestId: _, ...fields } = input;
      const attempt =
        this.#find<Attempt>("attempts", input.attemptId) ??
        fail("not_found", "No such attempt");
      const task = this.#get<Task>("tasks", attempt.taskId);
      this.#unused("decisions", input.id);
      const item = parse(contracts.decision, {
        ...fields,
        revision: 0,
        projectId: task.projectId,
        response: null,
        resolvingEvent: null,
      });
      db.prepare("INSERT INTO decisions VALUES (?, ?, ?, ?, ?)").run(
        item.id,
        item.projectId,
        item.attemptId,
        item.revision,
        JSON.stringify(item),
      );
      emit("decision.requested", item.projectId, "Decision requested", {
        taskId: task.id,
        attemptId: item.attemptId,
        decisionId: item.id,
        activity: true,
      });
      return item;
    });
  }

  // ---- contract routes -------------------------------------------------

  /** A contract Transport acting as one authenticated user. */
  transport(actor: string): Transport {
    return {
      request: async (route, input) => this.request(actor, route, input),
      subscribe: (after, receive) => this.subscribe(after, receive),
    };
  }

  request<K extends Route>(actor: string, route: K, raw: Input<K>): Output<K> {
    if (!Object.hasOwn(contracts.routes, route))
      fail("unsupported", "Unknown route");
    const handler = this.#handlers[route];
    if (!handler) fail("unsupported", `${route} is not provided by the store`);
    const input = parse(contracts.routes[route].input, raw);
    return handler(actor, input as never) as Output<K>;
  }

  /** Role identities may not approve their own or each other's work. */
  #human(actor: string) {
    if (this.#find("roles", actor))
      fail("denied_scope", "Only the user can approve");
  }

  #insertRoleVersion(item: Role) {
    const versionId = `${item.id}@${item.revision}`;
    this.db
      .prepare("INSERT INTO role_versions VALUES (?, ?, ?)")
      .run(versionId, item.id, JSON.stringify({ ...item, versionId }));
  }

  #update(
    table: "projects" | "roles" | "decisions",
    item: { id: string; revision: number },
  ) {
    this.db
      .prepare(`UPDATE ${table} SET revision = ?, body = ? WHERE id = ?`)
      .run(item.revision, JSON.stringify(item), item.id);
  }

  /** Project scope, existence, cycles and readiness, then the edge rows. */
  #checkTask(item: Task) {
    const owner = this.#find<Role>("roles", item.owner);
    if (owner && owner.projectId !== item.projectId)
      fail("denied_scope", "Owner belongs to another project");
    const others = this.#all<Task>(
      "SELECT body FROM tasks WHERE project_id = ? AND id <> ?",
      item.projectId,
      item.id,
    );
    if (new Set(item.predecessors).size !== item.predecessors.length)
      fail("invalid_input", "Repeated dependency");
    if (!contracts.validGraph([...others, item]))
      fail("invalid_input", "Missing or cyclic dependency");
    if (
      ["ready", "running", "waiting", "review"].includes(item.status) &&
      !item.predecessors.every(
        (key) => others.find((t) => t.id === key)?.status === "accepted",
      )
    )
      fail("invalid_input", "A dependency has not been accepted");
  }

  #writeTask(item: Task) {
    this.db
      .prepare(
        `INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id)
         DO UPDATE SET revision = excluded.revision, status = excluded.status, body = excluded.body`,
      )
      .run(
        item.id,
        item.projectId,
        item.planId,
        item.revision,
        item.status,
        JSON.stringify(item),
      );
    this.db
      .prepare("DELETE FROM task_dependencies WHERE task_id = ?")
      .run(item.id);
    const edge = this.db.prepare(
      "INSERT INTO task_dependencies VALUES (?, ?, ?)",
    );
    for (const key of item.predecessors) edge.run(item.projectId, item.id, key);
  }

  #handlers: {
    [K in Route]?: (
      actor: string,
      input: z.output<(typeof contracts.routes)[K]["input"]>,
    ) => Output<K>;
  } = {
    "GET /snapshot": () => this.snapshot(),
    "GET /summaries": () => this.summaries(),
    "GET /projects/{id}/draft": (_, input) => this.getDraft(input.id),
    "PUT /projects/{id}/draft": (actor, { id, ...input }) =>
      this.saveDraft(actor, { projectId: id, ...input }),
    "GET /projects": () =>
      this.#all<Project>("SELECT body FROM projects ORDER BY rowid"),
    "GET /projects/{id}/roles": (_, input) => {
      this.#get("projects", input.id);
      return this.#all<Role>(
        "SELECT body FROM roles WHERE project_id = ? ORDER BY rowid",
        input.id,
      );
    },

    "POST /projects": (actor, input) =>
      this.mutate(actor, "POST /projects", input, (db, emit) => {
        const item = parse(contracts.project, {
          id: randomUUID(),
          revision: 0,
          name: input.name,
          source: input.source,
          manualNote: "",
          evidence: [],
          lastMeaningfulEvent: null,
        });
        db.prepare("INSERT INTO projects VALUES (?, ?, ?)").run(
          item.id,
          item.revision,
          JSON.stringify(item),
        );
        emit("project.changed", item.id, "Project added", {
          recordId: item.id,
        });
        return item;
      }),

    "PATCH /projects/{id}": (actor, input) =>
      this.mutate(actor, "PATCH /projects/{id}", input, (_, emit) => {
        const before = this.#get<Project>("projects", input.id);
        current(before, input.revision);
        if (input.changes.leadRoleId !== undefined && input.changes.leadRoleId !== null) {
          const leadRole = this.#find<Role>("roles", input.changes.leadRoleId);
          if (!leadRole) fail("not_found", "No such lead role");
          if (leadRole.projectId !== before.id) {
            fail("denied_scope", "Lead role belongs to another project");
          }
        }
        const item = parse(contracts.project, {
          ...before,
          ...input.changes,
          revision: before.revision + 1,
        });
        this.#update("projects", item);
        const seq = emit("project.changed", item.id, "Project updated", {
          recordId: item.id,
          activity: item.manualNote !== before.manualNote,
        });
        return item.manualNote !== before.manualNote
          ? { ...item, lastMeaningfulEvent: seq }
          : item;
      }),

    "DELETE /projects/{id}": (actor, input) =>
      this.mutate(actor, "DELETE /projects/{id}", input, (db) => {
        const before = this.#get<Project>("projects", input.id);
        current(before, input.revision);
        const hasTable = (name: string) =>
          Boolean(
            db
              .prepare(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
              )
              .get(name),
          );

        const projectId = before.id;
        if (hasTable("run_claims")) {
          db.prepare(
            "DELETE FROM run_claims WHERE run_id IN (SELECT r.id FROM runs r JOIN tasks t ON t.id = r.task_id WHERE t.project_id = ?)",
          ).run(projectId);
        }
        if (hasTable("provider_events")) {
          db.prepare(
            "DELETE FROM provider_events WHERE attempt_id IN (SELECT a.id FROM attempts a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ?)",
          ).run(projectId);
        }
        if (hasTable("attempt_transcripts")) {
          db.prepare(
            "DELETE FROM attempt_transcripts WHERE attempt_id IN (SELECT a.id FROM attempts a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ?)",
          ).run(projectId);
        }
        db.prepare(
          "DELETE FROM artifacts WHERE workspace_id IN (SELECT id FROM workspaces WHERE project_id = ?) OR attempt_id IN (SELECT a.id FROM attempts a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ?)",
        ).run(projectId, projectId);
        db.prepare("DELETE FROM decisions WHERE project_id = ?").run(projectId);
        db.prepare(
          "DELETE FROM attempts WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)",
        ).run(projectId);
        db.prepare(
          "DELETE FROM runs WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)",
        ).run(projectId);
        db.prepare(
          "DELETE FROM messages WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)",
        ).run(projectId);
        db.prepare(
          "DELETE FROM task_reviews WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)",
        ).run(projectId);
        db.prepare("DELETE FROM task_dependencies WHERE project_id = ?").run(
          projectId,
        );
        db.prepare("DELETE FROM tasks WHERE project_id = ?").run(projectId);
        db.prepare("DELETE FROM plans WHERE project_id = ?").run(projectId);
        db.prepare("DELETE FROM sessions WHERE project_id = ?").run(projectId);
        db.exec("DROP TRIGGER IF EXISTS role_versions_no_delete");
        db.prepare(
          "DELETE FROM role_versions WHERE role_id IN (SELECT id FROM roles WHERE project_id = ?)",
        ).run(projectId);
        db.exec(
          "CREATE TRIGGER role_versions_no_delete BEFORE DELETE ON role_versions BEGIN SELECT RAISE(ABORT, 'role versions are immutable'); END;",
        );
        db.prepare("DELETE FROM roles WHERE project_id = ?").run(projectId);
        db.prepare("DELETE FROM workspaces WHERE project_id = ?").run(projectId);
        db.prepare("DELETE FROM layouts WHERE project_id = ?").run(projectId);
        db.prepare("DELETE FROM drafts WHERE project_id = ?").run(projectId);
        if (hasTable("project_summaries")) {
          db.prepare("DELETE FROM project_summaries WHERE project_id = ?").run(
            projectId,
          );
        }
        db.prepare("DELETE FROM events WHERE project_id = ?").run(projectId);
        db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);

        return { id: projectId, deleted: true as const };
      }),

    // For both POST routes below, `id` is the project from the path.
    "POST /projects/{id}/roles": (actor, input) =>
      this.mutate(actor, "POST /projects/{id}/roles", input, (db, emit) => {
        this.#get("projects", input.id);
        const item = parse(contracts.role, {
          ...input.role,
          id: randomUUID(),
          projectId: input.id,
          revision: 0,
        });
        db.prepare("INSERT INTO roles VALUES (?, ?, ?, ?)").run(
          item.id,
          item.projectId,
          item.revision,
          JSON.stringify(item),
        );
        this.#insertRoleVersion(item);
        emit("role.changed", item.projectId, "Role added", {
          recordId: item.id,
        });
        return item;
      }),

    "PATCH /roles/{id}": (actor, input) =>
      this.mutate(actor, "PATCH /roles/{id}", input, (_, emit) => {
        const before = this.#get<Role>("roles", input.id);
        current(before, input.revision);
        const item = parse(contracts.role, {
          ...before,
          ...input.changes,
          revision: before.revision + 1,
        });
        this.#update("roles", item);
        this.#insertRoleVersion(item);
        emit("role.changed", item.projectId, "Role updated", {
          recordId: item.id,
        });
        return item;
      }),

    "POST /projects/{id}/tasks": (actor, input) =>
      this.mutate(actor, "POST /projects/{id}/tasks", input, (_, emit) => {
        this.#get("projects", input.id);
        this.#unused("tasks", input.task.id);
        const item = parse(contracts.task, {
          ...input.task,
          projectId: input.id,
          revision: 0,
          execution: input.execution,
          status: input.status,
          planId: null,
          currentAttemptId: null,
        });
        this.#checkTask(item);
        this.#writeTask(item);
        emit("task.changed", item.projectId, "Task added", {
          taskId: item.id,
          recordId: item.id,
          activity: true,
        });
        return item;
      }),

    "PATCH /tasks/{id}": (actor, input) =>
      this.mutate(actor, "PATCH /tasks/{id}", input, (_, emit) => {
        const before = this.#get<Task>("tasks", input.id);
        current(before, input.revision);
        if (["accepted", "cancelled"].includes(before.status))
          fail("invalid_input", "A finished task cannot change");
        const { status, ...fields } = input.changes;
        const edited = Object.keys(fields).length > 0;
        if (edited && before.status === "review")
          fail("invalid_input", "Finish the review before editing");
        if (
          fields.owner !== undefined &&
          fields.owner !== before.owner &&
          before.currentAttemptId &&
          ["running", "waiting"].includes(before.status)
        )
          fail("denied_scope", "Stop the active run before reassigning");
        let item: Task = {
          ...before,
          ...fields,
          revision: before.revision + 1,
        };
        if (status && status !== before.status) {
          try {
            item = contracts.transition(
              { ...item, revision: before.revision },
              status,
            );
          } catch {
            fail("invalid_input", `Cannot move ${before.status} to ${status}`);
          }
        }
        item = parse(contracts.task, item);
        // Cancelling must stay possible even with unaccepted dependencies.
        if (edited || item.status !== "cancelled") this.#checkTask(item);
        this.#writeTask(item);
        emit("task.changed", item.projectId, "Task updated", {
          taskId: item.id,
          recordId: item.id,
          activity: true,
        });
        return item;
      }),

    "POST /tasks/{id}/review": (actor, input) =>
      this.mutate(actor, "POST /tasks/{id}/review", input, (db, emit) => {
        const before = this.#get<Task>("tasks", input.id);
        current(before, input.revision);
        this.#human(actor);
        const manual = before.execution === "manual" && before.owner === actor;
        let item: Task;
        try {
          item =
            input.result === "accept"
              ? contracts.transition(
                  before,
                  "accepted",
                  manual ? "complete" : "approve",
                  actor,
                )
              : before.status === "review"
                ? contracts.transition(before, "ready")
                : fail("invalid_input", "Task is not in review");
        } catch {
          fail("invalid_input", "Task cannot be reviewed in this state");
        }
        this.#writeTask(item);
        db.prepare("INSERT INTO task_reviews VALUES (?, ?, ?, ?, ?, ?)").run(
          item.id,
          item.revision,
          actor,
          input.result,
          JSON.stringify(input.evidence),
          new Date(this.now()).toISOString(),
        );
        emit(
          "task.changed",
          item.projectId,
          input.result === "accept" ? "Task accepted" : "Changes requested",
          { taskId: item.id, recordId: item.id, author: actor, activity: true },
        );
        return item;
      }),

    "POST /tasks/{id}/messages": (actor, input) =>
      this.mutate(actor, "POST /tasks/{id}/messages", input, (db, emit) => {
        const task = this.#get<Task>("tasks", input.id);
        const audience = this.#find<Role>("roles", input.audience);
        if (audience && audience.projectId !== task.projectId)
          fail("denied_scope", "Audience belongs to another project");
        // Saved is not delivered: only a provider acknowledgement may say so.
        const item = parse(contracts.message, {
          id: randomUUID(),
          author: actor,
          audience: input.audience,
          taskId: task.id,
          body: input.body,
          delivery: "queued",
          at: new Date(this.now()).toISOString(),
        });
        db.prepare("INSERT INTO messages VALUES (?, ?, ?)").run(
          item.id,
          item.taskId,
          JSON.stringify(item),
        );
        emit("message.changed", task.projectId, "Message queued", {
          taskId: task.id,
          recordId: item.id,
          author: actor,
          audience: item.audience,
          activity: true,
        });
        return item;
      }),

    "POST /decisions/{id}/resolve": (actor, input) =>
      this.mutate(actor, "POST /decisions/{id}/resolve", input, (_, emit) => {
        const before = this.#get<Decision>("decisions", input.id);
        current(before, input.revision);
        this.#human(actor);
        if (before.response !== null)
          fail("stale_state", "Decision already resolved");
        if (
          before.attemptId !== input.attemptId ||
          before.actionDigest !== input.actionDigest
        )
          fail("denied_scope", "Decision does not match this action");
        if (Date.parse(before.expiresAt) <= this.now())
          fail("denied_scope", "Decision expired");
        const attempt = this.#find<Attempt>("attempts", before.attemptId)!;
        const seq = emit(
          "decision.resolved",
          before.projectId,
          input.response === "grant" ? "Request granted" : "Request denied",
          {
            taskId: attempt.taskId,
            attemptId: before.attemptId,
            decisionId: before.id,
            author: actor,
            activity: true,
          },
        );
        const item = contracts.resolveDecision(before, input, seq, this.now());
        this.#update("decisions", item);
        return item;
      }),
  };
}
