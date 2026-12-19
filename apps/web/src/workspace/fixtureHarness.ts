import {
  resolveDecision,
  snapshot,
  transition,
  type Event,
  type Output,
  type Snapshot,
} from "@relay/contracts";
import { fakeTransport } from "@relay/client";
import {
  applyDelegationMode,
  createDefaultHybridPlan,
  evaluateDelegationClient,
} from "../plans/model.ts";
import { findLeadRole, YOU_OWNER } from "./state.ts";

export function createWorkspaceFixtureSeed(): Snapshot {
  const now = "2026-12-14T00:00:00Z";
  const future = new Date(Date.now()+86400000).toISOString();
  return snapshot.parse({
    cursor: 10,
    projects: [
      {
        id: "proj-inventory",
        revision: 1,
        name: "Inventory App",
        source: {
          kind: "git",
          canonicalFolder: "/synthetic/inventory-app",
          repoIdentity: "synthetic/inventory-app",
          available: true,
        },
        trust: "isolated",
        remoteAllowed: false,
        manualNote: "Confirm 3-day low-stock alert threshold with shift leads.",
        evidence: ["Mapped Square inventory fields"],
        lastMeaningfulEvent: 10,
      },
      {
        id: "proj-forecast",
        revision: 0,
        name: "Sales Forecast",
        source: {
          kind: "git",
          canonicalFolder: "/synthetic/sales-forecast",
          repoIdentity: "synthetic/sales-forecast",
          available: true,
        },
        trust: "read",
        remoteAllowed: false,
        manualNote: "",
        evidence: [],
        lastMeaningfulEvent: null,
      },
      {
        id: "proj-home",
        revision: 0,
        name: "Home Remote",
        source: {
          kind: "folder",
          canonicalFolder: "/synthetic/home-remote",
          repoIdentity: null,
          available: true,
        },
        trust: "metadata",
        remoteAllowed: false,
        manualNote: "",
        evidence: [],
        lastMeaningfulEvent: null,
      },
      {
        id: "proj-beat",
        revision: 0,
        name: "Beat Publisher",
        source: {
          kind: "folder",
          canonicalFolder: "/synthetic/beat-publisher",
          repoIdentity: null,
          available: false,
        },
        trust: "metadata",
        remoteAllowed: false,
        manualNote: "",
        evidence: [],
        lastMeaningfulEvent: null,
      },
    ],
    roles: [
      {
        id: "role-inv-lead",
        projectId: "proj-inventory",
        revision: 0,
        name: "Project lead",
        provider: "claude-code",
        model: "claude-sonnet",
        instructions: "Plan work, assign tasks and surface decisions.",
        execution: "managed",
        policy: ["approval-required"],
        limits: { seconds: 300, turns: 10 },
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: true,
          usage: true,
          interactive: true,
        },
      },
      {
        id: "role-inv-eng",
        projectId: "proj-inventory",
        revision: 0,
        name: "Engineer",
        provider: "codex",
        model: "codex-default",
        instructions: "Implement changes and run tests.",
        execution: "managed",
        policy: [],
        limits: { seconds: 300, turns: 12 },
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: true,
          usage: true,
          interactive: true,
        },
      },
      {
        id: "role-inv-design",
        projectId: "proj-inventory",
        revision: 0,
        name: "Designer",
        provider: "claude-code",
        model: "claude-sonnet",
        instructions: "Design the interface and check accessibility.",
        execution: "managed",
        policy: [],
        limits: { seconds: 180, turns: 6 },
        capabilities: {
          approval: true,
          interrupt: true,
          resume: false,
          steer: false,
          usage: false,
          interactive: false,
        },
      },
      {
        id: "role-inv-review",
        projectId: "proj-inventory",
        revision: 0,
        name: "Reviewer",
        provider: "ollama",
        model: "llama3.2",
        instructions: "Check the work against the project brief.",
        execution: "local",
        policy: [],
        limits: { seconds: 180, turns: 4 },
        capabilities: {
          approval: false,
          interrupt: true,
          resume: false,
          steer: false,
          usage: false,
          interactive: false,
        },
      },
      {
        id: "role-fc-eng",
        projectId: "proj-forecast",
        revision: 0,
        name: "Engineer",
        provider: "codex",
        model: "codex-default",
        instructions: "Compare Sunday forecasts with actuals.",
        execution: "managed",
        policy: [],
        limits: { seconds: 120, turns: 5 },
        capabilities: {
          approval: true,
          interrupt: true,
          resume: false,
          steer: false,
          usage: false,
          interactive: false,
        },
      },
    ],
    plans: [],
    tasks: [
      {
        id: "task-inv-1",
        projectId: "proj-inventory",
        planId: null,
        revision: 1,
        owner: "role-inv-eng",
        title: "Forecast seven days of demand",
        criteria: ["Flag products with fewer than 14 days of history"],
        predecessors: [],
        scope: ["forecast"],
        outputs: ["forecast-report"],
        status: "running",
        execution: "managed",
        currentAttemptId: "att-inv-1",
      },
      {
        id: "task-inv-2",
        projectId: "proj-inventory",
        planId: null,
        revision: 1,
        owner: "role-inv-design",
        title: "Design the low-stock warning",
        criteria: ["Place warning beside remaining quantity"],
        predecessors: [],
        scope: ["ui"],
        outputs: ["warning-spec"],
        status: "running",
        execution: "managed",
        currentAttemptId: null,
      },
      {
        id: "task-inv-3",
        projectId: "proj-inventory",
        planId: null,
        revision: 0,
        owner: "role-inv-review",
        title: "Verify alert thresholds",
        criteria: ["Confirm exact-threshold and missing-history cases"],
        predecessors: ["task-inv-1"],
        scope: ["review"],
        outputs: ["review-note"],
        status: "blocked",
        execution: "local",
        currentAttemptId: null,
      },
      {
        id: "task-inv-4",
        projectId: "proj-inventory",
        planId: null,
        revision: 2,
        owner: "role-inv-eng",
        title: "Map Square inventory fields",
        criteria: ["Map item IDs, locations and stock counts"],
        predecessors: [],
        scope: ["data"],
        outputs: ["field-map"],
        status: "accepted",
        execution: "managed",
        currentAttemptId: null,
      },
      {
        id: "task-fc-1",
        projectId: "proj-forecast",
        planId: null,
        revision: 0,
        owner: "role-fc-eng",
        title: "Compare Sunday forecasts with actuals",
        criteria: ["Report MAE by store"],
        predecessors: [],
        scope: ["forecast"],
        outputs: ["mae-table"],
        status: "running",
        execution: "managed",
        currentAttemptId: null,
      },
    ],
    runs: [
      {
        id: "run-inv-1",
        revision: 0,
        taskId: "task-inv-1",
        execution: "managed",
        state: "running",
        attemptIds: ["att-inv-1"],
        createdAt: now,
      },
    ],
    attempts: [
      {
        id: "att-inv-1",
        revision: 0,
        runId: "run-inv-1",
        taskId: "task-inv-1",
        execution: "managed",
        roleVersion: {
          id: "role-inv-eng",
          projectId: "proj-inventory",
          revision: 0,
          versionId: "rv-1",
          name: "Engineer",
          provider: "codex",
          model: "codex-default",
          instructions: "Implement changes and run tests.",
          execution: "managed",
          policy: [],
          limits: { seconds: 300, turns: 12 },
          capabilities: {
            approval: true,
            interrupt: true,
            resume: true,
            steer: true,
            usage: true,
            interactive: true,
          },
        },
        providerHandle: "fake-handle-1",
        state: "waiting",
        lease: null,
        heartbeat: now,
        workspaceId: null,
        usage: { tokens: 1200, cost: null },
        startedAt: now,
        endedAt: null,
        outcome: null,
        retryOf: null,
      },
    ],
    sessions: [],
    layouts: [],
    decisions: [
      {
        id: "dec-inv-1",
        revision: 0,
        projectId: "proj-inventory",
        attemptId: "att-inv-1",
        actionDigest:
          "Use 3 days of remaining stock as the low-stock alert threshold?",
        scope: ["forecast", "alerts"],
        expiresAt: future,
        response: null,
        resolvingEvent: null,
      },
    ],
    workspaces: [],
    artifacts: [
      {
        id: "art-inv-diff",
        workspaceId: "ws-inv-1",
        attemptId: "att-inv-1",
        kind: "diff",
        contentHash: "sha256:9f86d081884c7d659a2feaa0c55ad015",
        result:
          "--- a/src/forecast.ts\n+++ b/src/forecast.ts\n@@ -12,0 +13,3 @@\n+export function flagLowHistory(days: number) {\n+  return days < 14;\n+}",
        retainUntil: null,
      },
      {
        id: "art-inv-summary",
        workspaceId: "ws-inv-1",
        attemptId: "att-inv-1",
        kind: "evidence",
        contentHash: "sha256:4b227777d4dd1fc61c6f884f48641d02",
        result:
          "Transcript summary: Loaded 4 weeks of synthetic item counts and flagged 2 items with fewer than 14 days of history.",
        retainUntil: null,
      },
    ],
    messages: [
      {
        id: "msg-1",
        author: "Engineer",
        audience: "you",
        taskId: "task-inv-1",
        body: "Comparing each weekday with the same day over the last four weeks.",
        delivery: "acknowledged",
        at: now,
      },
      {
        id: "msg-2",
        author: "Designer",
        audience: "you",
        taskId: "task-inv-2",
        body: "Placing the low-stock warning beside the remaining quantity.",
        delivery: "acknowledged",
        at: now,
      },
    ],
  });
}

export interface FixtureClientOptions {
  providers?: Output<"GET /providers">;
}

export function createWorkspaceFixtureClient(
  seed = createWorkspaceFixtureSeed(),
  options: FixtureClientOptions = {},
) {
  const data = snapshot.parse(structuredClone(seed));
  const scans = new Map<string, Output<"POST /scans">>();
  const seenRequests = new Set<string>();
  let seq = data.cursor;

  const providers: Output<"GET /providers"> = options.providers ?? [
    {
      provider: "codex",
      available: true,
      capabilities: {
        approval: true,
        interrupt: true,
        resume: true,
        steer: true,
        usage: true,
        interactive: true,
      },
    },
    {
      provider: "claude-code",
      available: false,
      reason: "Claude Code credentials are not configured in this fixture.",
      capabilities: {
        approval: true,
        interrupt: true,
        resume: true,
        steer: false,
        usage: false,
        interactive: true,
      },
    },
    {
      provider: "ollama",
      available: false,
      reason: "Ollama daemon is not running on loopback.",
      capabilities: {
        approval: false,
        interrupt: true,
        resume: false,
        steer: false,
        usage: false,
        interactive: false,
      },
    },
  ];

  const nextId = (prefix: string) =>
    `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  let clientRef: ReturnType<typeof fakeTransport>;

  const emit = (
    type: Event["type"],
    projectId: string,
    summary: string,
    extra: {
      taskId?: string;
      attemptId?: string;
      decisionId?: string;
      recordId?: string;
      author?: string;
    } = {},
  ) => {
    seq += 1;
    data.cursor = seq;
    clientRef.publish({
      v: 1,
      seq,
      type,
      projectId,
      taskId: extra.taskId,
      attemptId: extra.attemptId,
      at: new Date().toISOString(),
      data: {
        summary,
        decisionId: extra.decisionId,
        recordId: extra.recordId,
        author: extra.author ?? "You",
      },
    });
  };

  clientRef = fakeTransport(data, {
    "GET /snapshot": () => structuredClone(data),
    "GET /projects": () => structuredClone(data.projects),
    "GET /providers": () => structuredClone(providers),
    "GET /projects/{id}/roles": ({ id }) =>
      structuredClone(data.roles.filter((r) => r.projectId === id)),

    "POST /scans": (input) => {
      const root = input.roots[0] ?? "/synthetic/root";
      const scanId = nextId("scan");
      const result: Output<"POST /scans"> = {
        id: scanId,
        status: "complete",
        candidates: [
          {
            id: "cand-checkout",
            name: "Checkout Service",
            source: {
              kind: "git",
              canonicalFolder: `${root}/checkout-service`,
              repoIdentity: "synthetic/checkout-service",
              available: true,
            },
          },
          {
            id: "cand-admin",
            name: "Admin Portal",
            source: {
              kind: "folder",
              canonicalFolder: `${root}/admin-portal`,
              repoIdentity: null,
              available: true,
            },
          },
          {
            id: "cand-existing",
            name: "Inventory App",
            source: {
              kind: "git",
              canonicalFolder: "/synthetic/inventory-app",
              repoIdentity: "synthetic/inventory-app",
              available: true,
            },
          },
        ],
      };
      scans.set(scanId, result);
      return structuredClone(result);
    },

    "GET /scans/{id}": ({ id }) => {
      const found = scans.get(id);
      if (!found) throw new Error("Scan not found");
      return structuredClone(found);
    },

    "POST /imports": (input) => {
      const scan = scans.get(input.scanId);
      if (!scan) throw new Error("Scan not found");
      const imported = [];
      for (const cid of input.candidateIds) {
        const cand = scan.candidates.find((c) => c.id === cid);
        if (!cand) continue;
        const duplicate = data.projects.some(
          (p) =>
            (cand.source.canonicalFolder &&
              p.source.canonicalFolder === cand.source.canonicalFolder) ||
            (cand.source.repoIdentity &&
              p.source.repoIdentity === cand.source.repoIdentity),
        );
        if (duplicate) continue;
        const proj = {
          id: nextId("proj"),
          revision: 0,
          name: cand.name,
          source: cand.source,
          trust: "metadata" as const,
          remoteAllowed: false,
          manualNote: "",
          evidence: [],
          lastMeaningfulEvent: null,
        };
        data.projects.push(proj);
        imported.push(proj);
        emit("project.changed", proj.id, `Imported ${proj.name}`, {recordId:proj.id});
      }
      return structuredClone(imported);
    },

    "POST /projects": (input) => {
      if (seenRequests.has(input.requestId)) {
        const existing = data.projects[data.projects.length - 1];
        if (existing) return existing;
      }
      seenRequests.add(input.requestId);
      const created = {
        id: nextId("proj"),
        revision: 0,
        name: input.name,
        source: input.source,
        trust: "metadata" as const,
        remoteAllowed: false,
        manualNote: "",
        evidence: [],
        lastMeaningfulEvent: null,
      };
      data.projects.push(created);
      const defaultRole = {
        id: nextId("role"),
        projectId: created.id,
        revision: 0,
        name: "Project lead",
        provider: "codex",
        model: "codex-default",
        instructions: "Coordinate tasks and surface decisions.",
        execution: "managed" as const,
        policy: [],
        limits: { seconds: 300, turns: 10 },
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: true,
          usage: true,
          interactive: true,
        },
      };
      data.roles.push(defaultRole);
      emit("project.changed", created.id, `Created project ${created.name}`, {
        recordId: created.id,
      });
      return structuredClone(created);
    },

    "PATCH /projects/{id}": (input) => {
      const idx = data.projects.findIndex((p) => p.id === input.id);
      if (idx === -1) throw new Error("Project not found");
      const current = data.projects[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale project revision");
      const updated = {
        ...current,
        ...input.changes,
        revision: current.revision + 1,
      };
      data.projects[idx] = updated;
      emit("project.changed", updated.id, `Updated details for ${updated.name}`, {
        recordId: updated.id,
      });
      return structuredClone(updated);
    },

    "DELETE /projects/{id}": (input) => {
      const idx = data.projects.findIndex((p) => p.id === input.id);
      if (idx === -1) throw new Error("Project not found");
      const current = data.projects[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale project revision");
      data.projects.splice(idx, 1);
      data.roles = data.roles.filter((r) => r.projectId !== input.id);
      data.plans = data.plans.filter((p) => p.projectId !== input.id);
      const removedTaskIds = new Set(
        data.tasks.filter((t) => t.projectId === input.id).map((t) => t.id),
      );
      data.tasks = data.tasks.filter((t) => t.projectId !== input.id);
      data.runs = data.runs.filter((r) => !removedTaskIds.has(r.taskId));
      data.attempts = data.attempts.filter((a) => !removedTaskIds.has(a.taskId));
      data.workspaces = data.workspaces.filter((w) => w.projectId !== input.id);
      data.sessions = data.sessions.filter((s) => s.projectId !== input.id);
      data.layouts = data.layouts.filter((l) => l.projectId !== input.id);
      data.decisions = data.decisions.filter((d) => d.projectId !== input.id);
      return { id: input.id, deleted: true as const };
    },

    "POST /projects/{id}/roles": (input) => {
      const created = {
        ...input.role,
        id: nextId("role"),
        projectId: input.id,
        revision: 0,
      };
      data.roles.push(created);
      emit("role.changed", input.id, `Added role ${created.name}`, {
        recordId: created.id,
      });
      return structuredClone(created);
    },

    "PATCH /roles/{id}": (input) => {
      const idx = data.roles.findIndex((r) => r.id === input.id);
      if (idx === -1) throw new Error("Role not found");
      const current = data.roles[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale role revision");
      const updated = {
        ...current,
        ...input.changes,
        revision: current.revision + 1,
      };
      data.roles[idx] = updated;
      emit("role.changed", updated.projectId, `Updated role ${updated.name}`, {
        recordId: updated.id,
      });
      return structuredClone(updated);
    },

    "POST /projects/{id}/tasks": (input) => {
      const created = {
        ...input.task,
        projectId: input.id,
        planId: null,
        revision: 0,
        status: input.status,
        execution: input.execution,
        currentAttemptId: null,
      };
      data.tasks.push(created);
      emit("task.changed", input.id, `Created task “${created.title}”`, {
        taskId: created.id,
        recordId: created.id,
      });
      return structuredClone(created);
    },

    "PATCH /tasks/{id}": (input) => {
      const idx = data.tasks.findIndex((t) => t.id === input.id);
      if (idx === -1) throw new Error("Task not found");
      const current = data.tasks[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale task revision");

      let nextTask = { ...current, ...input.changes };
      if (input.changes.status && input.changes.status !== current.status) {
        nextTask = transition(
          { ...current, owner: nextTask.owner },
          input.changes.status,
          "update",
          YOU_OWNER,
        );
        nextTask = { ...nextTask, ...input.changes, revision: current.revision + 1 };
      } else {
        nextTask.revision = current.revision + 1;
      }

      data.tasks[idx] = nextTask;
      emit("task.changed", nextTask.projectId, `Updated “${nextTask.title}”`, {
        taskId: nextTask.id,
        recordId: nextTask.id,
      });
      return structuredClone(nextTask);
    },

    "POST /tasks/{id}/messages": (input) => {
      const task = data.tasks.find((t) => t.id === input.id);
      if (!task) throw new Error("Task not found");
      const created = {
        id: nextId("msg"),
        author: YOU_OWNER,
        audience: input.audience,
        taskId: input.id,
        body: input.body,
        delivery: "queued" as const,
        at: new Date().toISOString(),
      };
      data.messages.push(created);
      emit("message.changed", task.projectId, `${task.title}: ${input.body}`, {
        taskId: task.id,
        recordId: created.id,
      });
      return structuredClone(created);
    },

    "POST /projects/{id}/plans": (input) => {
      const roles = data.roles.filter((r) => r.projectId === input.id);
      const recommendation =
        input.recommendation ??
        evaluateDelegationClient({
          objective: input.objective,
          steps: input.steps,
          roles,
        });
      const created = {
        id: nextId("plan"),
        projectId: input.id,
        revision: 0,
        objective: input.objective,
        steps: input.steps,
        approvalFingerprint: null,
        status: "proposed" as const,
        leadRoleId: input.leadRoleId ?? null,
        delegationMode: input.delegationMode ?? recommendation.mode,
        generationSource: input.generationSource ?? ("manual" as const),
        recommendation,
        comments: (input.comments ?? []).map((c) => ({
          ...c,
          kind: c.kind ?? ("comment" as const),
        })),
      };
      data.plans.push(created);
      emit("plan.changed", input.id, `Proposed plan for “${input.objective}”`, {
        recordId: created.id,
      });
      return structuredClone(created);
    },

    "POST /projects/{id}/plans/generate": (input) => {
      const project = data.projects.find((p) => p.id === input.id);
      if (!project) throw new Error("Project not found");
      const roles = data.roles.filter((r) => r.projectId === input.id);
      const lead = findLeadRole(roles, input.leadRoleId ?? project.leadRoleId);
      const baseSteps = createDefaultHybridPlan(input.objective, roles, lead);
      const activeRoleIds = data.sessions
        .filter((s) => s.projectId === input.id && s.state === "running")
        .map((s) => s.roleId);
      const initialRec = evaluateDelegationClient({
        objective: input.objective,
        steps: baseSteps,
        roles,
        activeRoleIds,
      });
      const mode =
        input.delegationMode && input.delegationMode !== "auto"
          ? input.delegationMode
          : initialRec.mode;
      const steps = applyDelegationMode(baseSteps, mode, roles, lead);
      const recommendation = evaluateDelegationClient({
        objective: input.objective,
        steps,
        roles,
        activeRoleIds,
      });
      const created = {
        id: nextId("plan"),
        projectId: input.id,
        revision: 0,
        objective: input.objective,
        steps,
        approvalFingerprint: null,
        status: "proposed" as const,
        leadRoleId: lead?.id ?? null,
        delegationMode: mode,
        generationSource: "fallback" as const,
        recommendation,
        comments: input.feedback?.trim()
          ? [
              {
                id: nextId("pcmt"),
                author: YOU_OWNER,
                body: input.feedback.trim(),
                at: new Date().toISOString(),
                kind: "comment" as const,
              },
            ]
          : [],
      };
      data.plans.push(created);
      emit("plan.changed", input.id, `Lead pushed build plan: ${input.objective}`, {
        recordId: created.id,
      });
      return structuredClone(created);
    },

    "PATCH /plans/{id}": (input) => {
      const idx = data.plans.findIndex((p) => p.id === input.id);
      if (idx === -1) throw new Error("Plan not found");
      const current = data.plans[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale plan revision");
      const roles = data.roles.filter((r) => r.projectId === current.projectId);
      const recommendation =
        input.recommendation ??
        evaluateDelegationClient({
          objective: input.objective,
          steps: input.steps,
          roles,
        });
      const updated = {
        ...current,
        revision: current.revision + 1,
        objective: input.objective,
        steps: input.steps,
        approvalFingerprint: null,
        leadRoleId:
          input.leadRoleId !== undefined ? input.leadRoleId : current.leadRoleId,
        delegationMode:
          input.delegationMode ?? current.delegationMode ?? recommendation.mode,
        recommendation,
      };
      data.plans[idx] = updated;
      emit("plan.changed", updated.projectId, `Updated plan “${updated.objective}”`, {
        recordId: updated.id,
      });
      return structuredClone(updated);
    },

    "POST /plans/{id}/comments": (input) => {
      const idx = data.plans.findIndex((p) => p.id === input.id);
      if (idx === -1) throw new Error("Plan not found");
      const current = data.plans[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale plan revision");
      const updated = {
        ...current,
        revision: current.revision + 1,
        comments: [
          ...(current.comments ?? []),
          {
            id: nextId("pcmt"),
            author: YOU_OWNER,
            body: input.body,
            at: new Date().toISOString(),
            kind: input.kind ?? ("comment" as const),
          },
        ],
      };
      data.plans[idx] = updated;
      emit("plan.changed", updated.projectId, `Comment added to plan “${updated.objective}”`, {
        recordId: updated.id,
      });
      return structuredClone(updated);
    },

    "POST /plans/{id}/retry": (input) => {
      const idx = data.plans.findIndex((p) => p.id === input.id);
      if (idx === -1) throw new Error("Plan not found");
      const current = data.plans[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale plan revision");
      const roles = data.roles.filter((r) => r.projectId === current.projectId);
      const lead = findLeadRole(roles, input.leadRoleId ?? current.leadRoleId);
      const baseSteps = createDefaultHybridPlan(current.objective, roles, lead);
      const rec0 = evaluateDelegationClient({
        objective: current.objective,
        steps: baseSteps,
        roles,
      });
      const mode =
        input.delegationMode && input.delegationMode !== "auto"
          ? input.delegationMode
          : rec0.mode;
      const steps = applyDelegationMode(baseSteps, mode, roles, lead);
      const recommendation = evaluateDelegationClient({
        objective: current.objective,
        steps,
        roles,
      });
      const comments = [...(current.comments ?? [])];
      if (input.feedback?.trim()) {
        comments.push({
          id: nextId("pcmt"),
          author: YOU_OWNER,
          body: input.feedback.trim(),
          at: new Date().toISOString(),
          kind: "retry" as const,
        });
      }
      comments.push({
        id: nextId("pcmt"),
        author: lead?.id ?? "lead",
        body: `Revised plan (${mode} mode, ${steps.length} steps). ${recommendation.summary}`,
        at: new Date().toISOString(),
        kind: "revision" as const,
      });
      const updated = {
        ...current,
        revision: current.revision + 1,
        steps,
        approvalFingerprint: null,
        leadRoleId: lead?.id ?? null,
        delegationMode: mode,
        recommendation,
        comments,
      };
      data.plans[idx] = updated;
      emit("plan.changed", updated.projectId, `Lead revised plan “${updated.objective}”`, {
        recordId: updated.id,
      });
      return structuredClone(updated);
    },

    "POST /plans/{id}/reject": (input) => {
      const idx = data.plans.findIndex((p) => p.id === input.id);
      if (idx === -1) throw new Error("Plan not found");
      const current = data.plans[idx]!;
      const updated = {
        ...current,
        revision: current.revision + 1,
        status: "cancelled" as const,
      };
      data.plans[idx] = updated;
      emit("plan.changed", updated.projectId, `Rejected plan “${updated.objective}”`, {
        recordId: updated.id,
      });
      return structuredClone(updated);
    },

    "POST /plans/{id}/approve": (input) => {
      const idx = data.plans.findIndex((p) => p.id === input.id);
      if (idx === -1) throw new Error("Plan not found");
      const current = data.plans[idx]!;
      const updated = {
        ...current,
        revision: current.revision + 1,
        approvalFingerprint: input.fingerprint,
        status: "approved" as const,
      };
      data.plans[idx] = updated;
      for (const s of updated.steps) {
        const hasDeps = s.predecessors.length > 0;
        data.tasks.push({
          ...s,
          projectId: updated.projectId,
          planId: updated.id,
          revision: 0,
          status: hasDeps ? "blocked" : "running",
          execution: s.owner === YOU_OWNER ? "manual" : "managed",
          currentAttemptId: null,
        });
      }
      emit("plan.changed", updated.projectId, `Approved plan “${updated.objective}”`, {
        recordId: updated.id,
      });
      return structuredClone(updated);
    },

    "POST /decisions/{id}/resolve": (input) => {
      const idx = data.decisions.findIndex((d) => d.id === input.id);
      if (idx === -1) throw new Error("Decision not found");
      const current = data.decisions[idx]!;
      const nextSeq = seq + 1;
      const resolved = resolveDecision(current, input, nextSeq);
      data.decisions[idx] = resolved;
      emit(
        "decision.resolved",
        resolved.projectId,
        `Decision ${resolved.response === "grant" ? "granted" : "denied"}: ${resolved.actionDigest}`,
        {
          attemptId: resolved.attemptId,
          decisionId: resolved.id,
          recordId: resolved.id,
        },
      );
      return structuredClone(resolved);
    },

    "POST /tasks/{id}/review": (input) => {
      const idx = data.tasks.findIndex((t) => t.id === input.id);
      if (idx === -1) throw new Error("Task not found");
      const current = data.tasks[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale task revision");
      const nextStatus = input.result === "accept" ? "accepted" : "ready";
      const updated = transition(
        current,
        nextStatus,
        input.result === "accept" ? "approve" : "update",
        YOU_OWNER,
      );
      data.tasks[idx] = updated;
      emit(
        "task.changed",
        updated.projectId,
        `Review ${input.result === "accept" ? "accepted" : "requested changes"} for “${updated.title}”`,
        {
          taskId: updated.id,
          recordId: updated.id,
        },
      );
      return structuredClone(updated);
    },

    "POST /tasks/{id}/runs": (input) => {
      const task = data.tasks.find((t) => t.id === input.id);
      if (!task) throw new Error("Task not found");
      if (task.revision !== input.revision) throw new Error("Stale task revision");
      const role = data.roles.find((r) => r.id === task.owner);
      const runId = nextId("run");
      const attId = nextId("att");
      const nowIso = new Date().toISOString();
      const createdRun = {
        id: runId,
        revision: 0,
        taskId: task.id,
        execution: input.execution,
        state: "running" as const,
        attemptIds: [attId],
        createdAt: nowIso,
      };
      const createdAttempt = {
        id: attId,
        revision: 0,
        runId,
        taskId: task.id,
        execution: input.execution,
        roleVersion: {
          id: role?.id ?? "role-manual",
          projectId: task.projectId,
          revision: role?.revision ?? 0,
          versionId: nextId("rv"),
          name: role?.name ?? "Manual",
          provider: role?.provider ?? "manual",
          model: role?.model ?? "default",
          instructions: role?.instructions ?? "",
          execution: input.execution,
          policy: role?.policy ?? [],
          limits: role?.limits ?? { seconds: 300, turns: 10 },
          capabilities: role?.capabilities ?? {
            approval: false,
            interrupt: false,
            resume: false,
            steer: false,
            usage: false,
            interactive: false,
          },
        },
        providerHandle: null,
        state: "running" as const,
        lease: null,
        heartbeat: nowIso,
        workspaceId: null,
        usage: { tokens: 0, cost: null },
        startedAt: nowIso,
        endedAt: null,
        outcome: null,
        retryOf: input.retryOf ?? null,
      };
      data.runs.push(createdRun);
      data.attempts.push(createdAttempt);
      task.currentAttemptId = attId;
      task.revision += 1;
      emit("run.changed", task.projectId, `Started run for “${task.title}”`, {
        taskId: task.id,
        attemptId: attId,
        recordId: runId,
      });
      return structuredClone(createdRun);
    },

    "POST /runs/{id}/actions": (input) => {
      const idx = data.runs.findIndex((r) => r.id === input.id);
      if (idx === -1) throw new Error("Run not found");
      const current = data.runs[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale run revision");
      const task = data.tasks.find((t) => t.id === current.taskId);
      const nextState =
        input.action === "cancel"
          ? ("cancelled" as const)
          : input.action === "interrupt" || input.action === "takeover"
            ? ("interrupted" as const)
            : input.action === "resume"
              ? ("running" as const)
              : current.state;
      const updated = {
        ...current,
        revision: current.revision + 1,
        state: nextState,
      };
      data.runs[idx] = updated;
      for (const att of data.attempts) {
        if (att.runId === updated.id) {
          att.state = nextState;
          att.revision += 1;
        }
      }
      if (task) {
        emit(
          "run.changed",
          task.projectId,
          `Run ${input.action}${input.context ? `: ${input.context}` : ""} on “${task.title}”`,
          {
            taskId: task.id,
            attemptId: updated.attemptIds[updated.attemptIds.length - 1],
            recordId: updated.id,
          },
        );
      }
      return structuredClone(updated);
    },

    "GET /runs/{id}/artifacts": ({ id }) => {
      const run = data.runs.find((r) => r.id === id);
      if (!run) return [];
      return structuredClone(
        data.artifacts.filter((a) => run.attemptIds.includes(a.attemptId)),
      );
    },
  });

  return clientRef;
}
