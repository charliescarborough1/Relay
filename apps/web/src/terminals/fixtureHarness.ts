import { resolveDecision, snapshot, type Snapshot } from "@relay/contracts";
import { fakeTransport } from "@relay/client";
import { createWorkspaceFixtureSeed } from "../workspace/fixtureHarness.ts";

export function createTerminalsFixtureSeed(): Snapshot {
  const base = createWorkspaceFixtureSeed();
  const now = "2026-12-14T01:00:00Z";
  return snapshot.parse({
    ...base,
    roles: [
      ...base.roles.map((r) =>
        r.id === "role-inv-eng" || r.id === "role-fc-eng"
          ? { ...r, execution: "interactive" as const }
          : r,
      ),
    ],
    sessions: [
      {
        id: "sess-inv-eng",
        revision: 0,
        projectId: "proj-inventory",
        roleId: "role-inv-eng",
        runtimeIdentity: "tmux:relay-inv-eng",
        cwd: "/synthetic/inventory-app",
        verifiedAt: now,
        attachMode: "writer",
        state: "running",
      },
      {
        id: "sess-fc-eng",
        revision: 0,
        projectId: "proj-forecast",
        roleId: "role-fc-eng",
        runtimeIdentity: "tmux:relay-fc-eng",
        cwd: "/synthetic/sales-forecast",
        verifiedAt: now,
        attachMode: "viewer",
        state: "interrupted",
      },
    ],
    layouts: [
      {
        projectId: "proj-inventory",
        revision: 0,
        panes: [
          { kind: "session", targetId: "proj-inventory:role-inv-eng" },
          { kind: "activity", targetId: "proj-inventory:role-inv-design" },
        ],
      },
    ],
  });
}

export function createTerminalsFixtureClient(
  seed = createTerminalsFixtureSeed(),
) {
  const data = snapshot.parse(structuredClone(seed));
  let seq = data.cursor;
  let clientRef: ReturnType<typeof fakeTransport>;

  const emit = (
    type:
      | "session.changed"
      | "layout.changed"
      | "project.changed"
      | "task.changed"
      | "decision.resolved",
    projectId: string,
    summary: string,
    recordId: string,
    extra: { attemptId?: string; decisionId?: string } = {},
  ) => {
    seq += 1;
    data.cursor = seq;
    clientRef.publish({
      v: 1,
      seq,
      type,
      projectId,
      attemptId: extra.attemptId,
      at: new Date().toISOString(),
      data: {
        summary,
        recordId,
        decisionId: extra.decisionId,
        author: "You",
      },
    });
  };

  clientRef = fakeTransport(data, {
    "GET /snapshot": () => structuredClone(data),
    "GET /projects": () => structuredClone(data.projects),
    "GET /providers": () => [],
    "GET /projects/{id}/roles": ({ id }) =>
      structuredClone(data.roles.filter((r) => r.projectId === id)),

    "POST /sessions": (input) => {
      const project = data.projects.find((p) => p.id === input.projectId);
      const cwd = input.cwd ?? project?.source.canonicalFolder ?? undefined;
      const created = {
        id: `sess-${Date.now().toString(36)}`,
        revision: 0,
        projectId: input.projectId,
        roleId: input.roleId,
        runtimeIdentity: `tmux:relay-${input.roleId}`,
        ...(cwd ? { cwd } : {}),
        verifiedAt: new Date().toISOString(),
        attachMode: "writer" as const,
        state: "running" as const,
      };
      data.sessions.push(created);
      emit(
        "session.changed",
        created.projectId,
        `Started session for ${created.roleId}${cwd ? ` in ${cwd}` : ""}`,
        created.id,
      );
      return structuredClone(created);
    },

    "POST /sessions/{id}/move": (input) => {
      const idx = data.sessions.findIndex((s) => s.id === input.id);
      if (idx === -1) throw new Error("Session not found");
      const current = data.sessions[idx]!;
      data.sessions[idx] = {
        ...current,
        revision: current.revision + 1,
        state: "cancelled" as const,
      };
      const next = {
        id: `sess-${Date.now().toString(36)}`,
        revision: 0,
        projectId: current.projectId,
        roleId: current.roleId,
        runtimeIdentity: `tmux:relay-${current.roleId}-moved`,
        cwd: input.cwd,
        verifiedAt: new Date().toISOString(),
        attachMode: "writer" as const,
        state: "running" as const,
      };
      data.sessions.push(next);
      emit(
        "session.changed",
        next.projectId,
        `Moved session to ${input.cwd}`,
        next.id,
      );
      return structuredClone(next);
    },

    "POST /sessions/{id}/attach": (input) => {
      const idx = data.sessions.findIndex((s) => s.id === input.id);
      if (idx === -1) throw new Error("Session not found");
      const current = data.sessions[idx]!;
      const updated = {
        ...current,
        revision: current.revision + 1,
        attachMode: input.mode,
        state: "running" as const,
        verifiedAt: new Date().toISOString(),
      };
      data.sessions[idx] = updated;
      emit(
        "session.changed",
        updated.projectId,
        `Attached session (${input.mode})`,
        updated.id,
      );
      return {
        ticket: `ticket-${updated.id}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        lease:
          input.mode === "writer"
            ? {
                holder: "browser",
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              }
            : null,
      };
    },

    "POST /sessions/{id}/stop": (input) => {
      const idx = data.sessions.findIndex((s) => s.id === input.id);
      if (idx === -1) throw new Error("Session not found");
      const current = data.sessions[idx]!;
      const updated = {
        ...current,
        revision: current.revision + 1,
        state: "cancelled" as const,
      };
      data.sessions[idx] = updated;
      emit("session.changed", updated.projectId, "Stopped session", updated.id);
      return structuredClone(updated);
    },

    "PUT /projects/{id}/layout": (input) => {
      const idx = data.layouts.findIndex((l) => l.projectId === input.id);
      const next = {
        projectId: input.id,
        revision: (idx === -1 ? 0 : data.layouts[idx]!.revision) + 1,
        panes: input.panes,
      };
      if (idx === -1) data.layouts.push(next);
      else data.layouts[idx] = next;
      emit("layout.changed", input.id, "Saved terminal layout", input.id);
      return structuredClone(next);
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
      emit("project.changed", updated.id, `Updated ${updated.name}`, updated.id);
      return structuredClone(updated);
    },

    "PATCH /tasks/{id}": (input) => {
      const idx = data.tasks.findIndex((t) => t.id === input.id);
      if (idx === -1) throw new Error("Task not found");
      const current = data.tasks[idx]!;
      if (current.revision !== input.revision) throw new Error("Stale task revision");
      const updated = {
        ...current,
        ...input.changes,
        revision: current.revision + 1,
      };
      data.tasks[idx] = updated;
      emit("task.changed", updated.projectId, `Updated ${updated.title}`, updated.id);
      return structuredClone(updated);
    },

    "POST /decisions/{id}/resolve": (input) => {
      const idx = data.decisions.findIndex((d) => d.id === input.id);
      if (idx === -1) throw new Error("Decision not found");
      const current = data.decisions[idx]!;
      const resolved = resolveDecision(current, input, seq + 1);
      data.decisions[idx] = resolved;
      emit("decision.resolved", resolved.projectId, "Resolved decision", resolved.id, {
        attemptId: resolved.attemptId,
        decisionId: resolved.id,
      });
      return structuredClone(resolved);
    },

    "POST /runs/{id}/actions": (input) => {
      const idx = data.runs.findIndex((r) => r.id === input.id);
      if (idx === -1) throw new Error("Run not found");
      const current = data.runs[idx]!;
      const updated = {
        ...current,
        revision: current.revision + 1,
        state:
          input.action === "cancel"
            ? ("cancelled" as const)
            : input.action === "interrupt" || input.action === "takeover"
              ? ("interrupted" as const)
              : ("running" as const),
      };
      data.runs[idx] = updated;
      return structuredClone(updated);
    },

    "GET /runs/{id}/artifacts": () => [],
  });

  return clientRef;
}
