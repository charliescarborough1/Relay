import { z } from "zod";
import {
  id,
  time,
  revision,
  source,
  project,
  roleFields,
  role,
  step,
  task,
  taskState,
  steps,
  plan,
  planComment,
  delegationRecommendation,
  run,
  execution,
  artifact,
  message,
  decision,
  session,
  attachMode,
  layout,
  lease,
  capabilities,
  snapshot,
  attempt,
  usage,
} from "./records.ts";
export const prefix = "/api/v1";
export const browserSession = {
  path: "/auth/session",
  claim: z.strictObject({ code: z.string().min(1).max(64) }),
  info: z.strictObject({ csrfToken: id, expiresAt: time }),
} as const;
export const failure = z.strictObject({
  code: z.enum([
    "invalid_input",
    "unauthenticated",
    "internal_error",
    "stale_state",
    "denied_scope",
    "provider_unavailable",
    "not_found",
    "unsupported",
    "cursor_expired",
  ]),
  message: id,
});
export const availability = z.strictObject({
  provider: id,
  available: z.boolean(),
  reason: id.optional(),
  capabilities,
});
const scan = z.strictObject({
  id,
  status: z.enum(["scanning", "complete", "cancelled", "failed"]),
  candidates: z.array(z.strictObject({ id, name: id, source })),
});
const read = z.strictObject({}),
  byId = z.strictObject({ id });
const create = z.strictObject({ requestId: id }),
  edit = create.extend({ id, revision });
const route = <I extends z.ZodType, O extends z.ZodType>(
  input: I,
  output: O,
) => ({ input, output });
export const draft = z.strictObject({
  projectId: id,
  revision,
  body: z.string().max(100000),
  route: id,
});
export const projectSummary = z.strictObject({
  projectId: id,
  status: z.enum([
    "needs_input",
    "in_progress",
    "blocked",
    "paused",
    "queued",
    "complete",
    "no_tasks",
  ]),
  completed: revision,
  total: revision,
  needsInput: z.strictObject({
    decisions: revision,
    waiting: revision,
    reviews: revision,
  }),
  folderUnavailable: z.boolean(),
  failedAttempts: z.array(id),
  lastMeaningfulEvent: revision.nullable(),
});
export const routes = {
  "GET /summaries": route(read, z.array(projectSummary)),
  "GET /projects/{id}/draft": route(byId, draft),
  "PUT /projects/{id}/draft": route(
    edit.extend({ body: draft.shape.body, route: id }),
    draft,
  ),
  "GET /health": route(read, z.strictObject({ ok: z.boolean() })),
  "GET /providers": route(read, z.array(availability)),
  "GET /snapshot": route(read, snapshot),
  "POST /scans": route(create.extend({ roots: z.array(id).min(1) }), scan),
  "GET /scans/{id}": route(byId, scan),
  "POST /scans/{id}/cancel": route(create.extend({ id }), scan),
  "POST /imports": route(
    create.extend({ scanId: id, candidateIds: z.array(id).min(1) }),
    z.array(project),
  ),
  "GET /projects": route(read, z.array(project)),
  "POST /projects": route(create.extend({ name: id, source }), project),
  "PATCH /projects/{id}": route(
    edit.extend({
      changes: z
        .strictObject({
          name: id,
          source,
          manualNote: z.string(),
          trust: project.shape.trust.removeDefault(),
          remoteAllowed: z.boolean(),
          leadRoleId: id.nullable(),
        })
        .partial(),
    }),
    project,
  ),
  "DELETE /projects/{id}": route(
    edit,
    z.strictObject({ id, deleted: z.literal(true) }),
  ),
  "GET /projects/{id}/roles": route(byId, z.array(role)),
  "POST /projects/{id}/roles": route(
    create.extend({ id, role: roleFields }),
    role,
  ),
  "PATCH /roles/{id}": route(
    edit.extend({ changes: roleFields.partial() }),
    role,
  ),
  "POST /projects/{id}/tasks": route(
    create.extend({
      id,
      task: step,
      execution,
      status: z.enum(["draft", "blocked", "ready"]),
    }),
    task,
  ),
  "PATCH /tasks/{id}": route(
    edit.extend({
      changes: step
        .omit({ id: true })
        .partial()
        .extend({ status: taskState.exclude(["accepted"]).optional() }),
    }),
    task,
  ),
  "POST /tasks/{id}/messages": route(
    create.extend({ id, audience: id, body: id }),
    message,
  ),
  "POST /projects/{id}/plans": route(
    create.extend({
      id,
      objective: id,
      steps,
      leadRoleId: id.nullable().optional(),
      delegationMode: z.enum(["single", "parallel"]).optional(),
      generationSource: z.enum(["provider", "fallback", "manual", "api"]).optional(),
      recommendation: delegationRecommendation.nullable().optional(),
      comments: z.array(planComment).optional(),
    }),
    plan,
  ),
  "POST /projects/{id}/plans/generate": route(
    create.extend({
      id,
      objective: id,
      leadRoleId: id.optional(),
      delegationMode: z.enum(["auto", "single", "parallel"]).optional(),
      feedback: z.string().optional(),
      previousPlanId: id.optional(),
    }),
    plan,
  ),
  "PATCH /plans/{id}": route(
    edit.extend({
      objective: id,
      steps,
      leadRoleId: id.nullable().optional(),
      delegationMode: z.enum(["single", "parallel"]).optional(),
      recommendation: delegationRecommendation.nullable().optional(),
    }),
    plan,
  ),
  "POST /plans/{id}/comments": route(
    edit.extend({
      body: id,
      kind: z.enum(["comment", "retry"]).optional(),
    }),
    plan,
  ),
  "POST /plans/{id}/retry": route(
    edit.extend({
      feedback: z.string().optional(),
      delegationMode: z.enum(["auto", "single", "parallel"]).optional(),
      leadRoleId: id.optional(),
    }),
    plan,
  ),
  "POST /plans/{id}/reject": route(edit, plan),
  "POST /plans/{id}/approve": route(
    edit.extend({
      fingerprint: id,
      dispatch: z.boolean().optional(),
      sendToInteractivePanes: z.boolean().optional(),
    }),
    plan,
  ),
  "POST /tasks/{id}/runs": route(
    edit.extend({ execution, retryOf: id.optional() }),
    run,
  ),
  "POST /runs/{id}/actions": route(
    edit.extend({
      action: z.enum(["interrupt", "cancel", "resume", "steer", "takeover"]),
      context: id.optional(),
    }),
    run,
  ),
  "GET /runs/{id}/artifacts": route(byId, z.array(artifact)),
  "POST /decisions/{id}/resolve": route(
    edit.extend({
      attemptId: id,
      actionDigest: id,
      response: z.enum(["grant", "deny"]),
    }),
    decision,
  ),
  "POST /tasks/{id}/review": route(
    edit.extend({
      result: z.enum(["accept", "changes"]),
      evidence: z.array(id),
    }),
    task,
  ),
  "POST /sessions": route(
    create.extend({
      projectId: id,
      roleId: id,
      profileId: id,
      cwd: id.optional(),
    }),
    session,
  ),
  "POST /sessions/{id}/attach": route(
    edit.extend({ mode: attachMode }),
    z.strictObject({ ticket: id, expiresAt: time, lease: lease.nullable() }),
  ),
  "POST /sessions/{id}/stop": route(
    edit.extend({ runtimeIdentity: id }),
    session,
  ),
  "POST /sessions/{id}/move": route(
    edit.extend({
      cwd: id,
      profileId: id.optional(),
    }),
    session,
  ),
  "POST /sessions/{id}/send": route(
    create.extend({ id, text: id }),
    z.strictObject({ sent: z.boolean(), sessionId: id }),
  ),
  "PUT /projects/{id}/layout": route(
    edit.extend({ panes: layout.shape.panes }),
    layout,
  ),
};
export type Route = keyof typeof routes;
export type Input<K extends Route> = z.input<(typeof routes)[K]["input"]>;
export type Output<K extends Route> = z.output<(typeof routes)[K]["output"]>;
export const event = z
  .strictObject({
    v: z.literal(1),
    seq: z.int().positive(),
    type: z.enum([
      "project.changed",
      "role.changed",
      "plan.changed",
      "task.changed",
      "run.changed",
      "attempt.changed",
      "decision.requested",
      "decision.resolved",
      "session.changed",
      "layout.changed",
      "workspace.changed",
      "artifact.created",
      "message.changed",
    ]),
    projectId: id,
    taskId: id.optional(),
    attemptId: id.optional(),
    at: time,
    data: z.strictObject({
      summary: id,
      decisionId: id.optional(),
      recordId: id.optional(),
      author: id.optional(),
      audience: id.optional(),
    }),
  })
  .refine(
    (e) =>
      !e.type.startsWith("decision.") || !!(e.attemptId && e.data.decisionId),
  );
export type Event = z.infer<typeof event>;
export const sockets = {
  "WS /events": {
    subscribe: z.strictObject({ after: revision }),
    receive: event,
  },
  "WS /terminal/{sessionId}": {
    attach: z.strictObject({ ticket: id }),
    bytes: z.instanceof(Uint8Array),
    control: z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("resize"),
        cols: z.int().positive(),
        rows: z.int().positive(),
      }),
      z.strictObject({ type: z.literal("lease"), lease: lease.nullable() }),
      z.strictObject({ type: z.literal("detach") }),
    ]),
  },
};
export interface Transport {
  request<K extends Route>(route: K, input: Input<K>): Promise<Output<K>>;
  subscribe(after: number, receive: (item: Event) => void): () => void;
}
type Attempt = z.infer<typeof attempt>;
export interface Adapter {
  health(): Promise<z.infer<typeof availability>>;
  start(context: Attempt): Promise<string>;
  events(context: Attempt): AsyncIterable<Event>;
  respond(context: Attempt, grant: z.infer<typeof decision>): Promise<void>;
  interrupt(context: Attempt): Promise<void>;
  resume(context: Attempt): Promise<string>;
  steer(context: Attempt, text: string): Promise<void>;
  usage(context: Attempt): Promise<z.infer<typeof usage>>;
}
