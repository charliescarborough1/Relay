import { z } from "zod";
// Browser schemas must run under the local service content security policy.
z.config({ jitless: true });
export const id = z.string().trim().min(1);
export const time = z.iso.datetime({ offset: true });
export const revision = z.int().nonnegative();
const entity = { id, revision };
export const source = z
  .strictObject({
    kind: z.enum(["git", "folder", "bookmark", "manual"]),
    canonicalFolder: id.nullable(),
    repoIdentity: id.nullable(),
    url: z.url().optional(),
    available: z.boolean(),
  })
  .refine((s) =>
    s.kind === "bookmark"
      ? !!s.url && !s.canonicalFolder
      : s.kind === "manual"
        ? s.canonicalFolder === null && s.repoIdentity === null && !s.url
        : !!s.canonicalFolder && (s.kind !== "git" || !!s.repoIdentity),
  );
export const project = z.strictObject({
  ...entity,
  name: id,
  source,
  trust: z.enum(["metadata", "read", "isolated"]).default("metadata"),
  remoteAllowed: z.boolean().default(false),
  leadRoleId: id.nullable().optional(),
  manualNote: z.string(),
  evidence: z.array(id),
  lastMeaningfulEvent: revision.nullable(),
});
export const capabilities = z.strictObject({
  approval: z.boolean(),
  interrupt: z.boolean(),
  resume: z.boolean(),
  steer: z.boolean(),
  usage: z.boolean(),
  interactive: z.boolean(),
});
export const execution = z.enum(["managed", "interactive", "manual", "local"]);
export const roleFields = z.strictObject({
  name: id,
  provider: id,
  model: id,
  instructions: z.string(),
  capabilities,
  policy: z.array(id),
  limits: z.strictObject({
    seconds: z.int().positive(),
    turns: z.int().positive(),
  }),
  execution,
});
export const role = roleFields.extend({ ...entity, projectId: id });
export const roleVersion = role.extend({ versionId: id }).transform((value) =>
  Object.freeze({
    ...value,
    capabilities: Object.freeze(value.capabilities),
    policy: Object.freeze(value.policy),
    limits: Object.freeze(value.limits),
  }),
);
export const taskState = z.enum([
  "draft",
  "blocked",
  "ready",
  "running",
  "waiting",
  "review",
  "accepted",
  "cancelled",
]);
export const step = z.strictObject({
  id,
  owner: id,
  criteria: z.array(id).min(1),
  predecessors: z.array(id),
  scope: z.array(id),
  outputs: z.array(id),
  title: id,
});
export function validGraph(
  steps: Pick<z.infer<typeof step>, "id" | "predecessors">[],
) {
  const graph = new Map(steps.map((s) => [s.id, s.predecessors]));
  const visiting = new Set<string>(),
    done = new Set<string>();
  function visit(key: string): boolean {
    if (done.has(key)) return true;
    const deps = graph.get(key);
    if (!deps || visiting.has(key)) return false;
    visiting.add(key);
    if (!deps.every(visit)) return false;
    visiting.delete(key);
    done.add(key);
    return true;
  }
  return graph.size === steps.length && steps.every((s) => visit(s.id));
}
export const steps = z
  .array(step)
  .min(1)
  .refine(validGraph, "Missing or cyclic dependency");
export const planComment = z.strictObject({
  id,
  author: id,
  body: id,
  at: time,
  kind: z.enum(["comment", "retry", "revision"]).default("comment"),
});
export const delegationRecommendation = z.strictObject({
  mode: z.enum(["single", "parallel"]),
  summary: id,
  rationale: id,
  activeAgentCount: revision,
  parallelStepCount: revision,
  estimatedSingleTokens: revision,
  estimatedParallelTokens: revision,
  estimatedSpeedup: z.number().positive(),
  tokenOverheadPercent: z.int(),
});
export const plan = z.strictObject({
  ...entity,
  projectId: id,
  objective: id,
  steps,
  approvalFingerprint: id.nullable(),
  status: z.enum([
    "proposed",
    "approved",
    "running",
    "paused",
    "review",
    "accepted",
    "cancelled",
  ]),
  leadRoleId: id.nullable().optional(),
  delegationMode: z.enum(["single", "parallel"]).optional(),
  generationSource: z.enum(["provider", "fallback", "manual", "api"]).optional(),
  recommendation: delegationRecommendation.nullable().optional(),
  comments: z.array(planComment).optional(),
});
export const task = step
  .extend({
    revision,
    projectId: id,
    planId: id.nullable(),
    status: taskState,
    execution,
    currentAttemptId: id.nullable(),
  })
  .refine((t) => !t.predecessors.includes(t.id));
export const processState = z.enum([
  "queued",
  "starting",
  "running",
  "waiting",
  "stopping",
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
  "unknown",
]);
export const lease = z.strictObject({ holder: id, expiresAt: time });
export const usage = z.strictObject({
  tokens: revision.nullable(),
  cost: z.number().nonnegative().nullable(),
});
export const run = z.strictObject({
  ...entity,
  taskId: id,
  execution,
  state: processState,
  attemptIds: z.array(id),
  createdAt: time,
});
export const attempt = z.strictObject({
  ...entity,
  runId: id,
  taskId: id,
  execution,
  roleVersion,
  providerHandle: id.nullable(),
  state: processState,
  lease: lease.nullable(),
  heartbeat: time.nullable(),
  workspaceId: id.nullable(),
  usage,
  startedAt: time.nullable(),
  endedAt: time.nullable(),
  outcome: id.nullable(),
  retryOf: id.nullable(),
});
export const attachMode = z.enum(["writer", "viewer"]);
export const session = z.strictObject({
  ...entity,
  projectId: id,
  roleId: id,
  runtimeIdentity: id,
  cwd: id.optional(),
  verifiedAt: time,
  attachMode,
  state: processState,
});
export const layout = z.strictObject({
  projectId: id,
  revision,
  panes: z
    .array(
      z
        .strictObject({
          kind: z.enum(["session", "activity", "local"]),
          targetId: id,
        })
        .nullable(),
    )
    .refine((a) => [1, 2, 4].includes(a.length)),
});
export const decision = z
  .strictObject({
    ...entity,
    projectId: id,
    attemptId: id,
    actionDigest: id,
    scope: z.array(id),
    expiresAt: time,
    response: z.enum(["grant", "deny"]).nullable(),
    resolvingEvent: revision.nullable(),
  })
  .refine((d) => (d.response === null) === (d.resolvingEvent === null));
export const workspace = z.strictObject({
  ...entity,
  projectId: id,
  baseCommit: id,
  branch: id,
  path: id,
  writerLease: lease.nullable(),
});
export const artifact = z.strictObject({
  id,
  workspaceId: id,
  attemptId: id,
  kind: z.enum(["diff", "manifest", "evidence"]),
  contentHash: id,
  result: id,
  retainUntil: time.nullable(),
});
export const message = z.strictObject({
  id,
  author: id,
  audience: id,
  taskId: id,
  body: id,
  delivery: z.enum(["queued", "acknowledged", "failed"]),
  at: time,
});
export const snapshot = z.strictObject({
  cursor: revision,
  projects: z.array(project),
  roles: z.array(role),
  plans: z.array(plan),
  tasks: z.array(task),
  runs: z.array(run),
  attempts: z.array(attempt),
  sessions: z.array(session),
  layouts: z.array(layout),
  decisions: z.array(decision),
  workspaces: z.array(workspace),
  artifacts: z.array(artifact),
  messages: z.array(message),
});
export type Snapshot = z.infer<typeof snapshot>;
