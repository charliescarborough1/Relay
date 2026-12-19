import type { Snapshot } from "@relay/contracts";
import type { Project, Role, Task } from "../workspace/state.ts";

export type Session = Snapshot["sessions"][number];
export type SavedLayout = Snapshot["layouts"][number];
export type PaneCount = 1 | 2 | 4;
export type PaneKind = "session" | "activity" | "local";

export interface PaneSlot {
  projectId: string;
  roleId: string;
  kind: PaneKind;
}

export interface ProjectTerminalLayout {
  count: PaneCount;
  panes: PaneSlot[];
}

export const MOBILE_BREAKPOINT_PX = 740;

export function isMobileViewport(width: number): boolean {
  return width <= MOBILE_BREAKPOINT_PX;
}

export function effectivePaneCount(
  savedCount: PaneCount,
  isMobile: boolean,
  zoomedPane: number | null,
): number {
  if (zoomedPane !== null) return 1;
  if (isMobile) return 1;
  return savedCount;
}

export function inferPaneKind(role: Role | undefined): PaneKind {
  if (!role) return "session";
  if (role.execution === "local") return "local";
  if (role.execution === "managed") return "activity";
  return "session";
}

export function resolveProfileIdForRole(role: Role | undefined): string {
  const provider = role?.provider.trim().toLowerCase();
  if (provider === "codex") return "codex";
  if (provider === "claude" || provider === "claude-code") return "claude";
  if (provider === "agy" || provider === "antigravity") return "agy";
  if (provider === "ollama") return "ollama";
  return "fixture";
}

export function defaultProjectLayout(
  projectId: string,
  roles: Role[],
  saved?: SavedLayout,
): ProjectTerminalLayout {
  const projectRoles = roles.filter((r) => r.projectId === projectId);
  const fallbackRoleId = projectRoles[0]?.id ?? "";

  if (saved && saved.panes.length > 0) {
    const count = ([1, 2, 4].includes(saved.panes.length)
      ? saved.panes.length
      : 1) as PaneCount;
    const panes: PaneSlot[] = Array.from({ length: 4 }, (_, i) => {
      const entry = saved.panes[i];
      if (entry) {
        const [projId, roleId] = parseTargetId(entry.targetId, projectId, fallbackRoleId);
        return {
          projectId: projId,
          roleId,
          kind: entry.kind,
        };
      }
      const role = projectRoles[i % Math.max(1, projectRoles.length)];
      return {
        projectId,
        roleId: role?.id ?? fallbackRoleId,
        kind: inferPaneKind(role),
      };
    });
    return { count, panes };
  }

  const panes: PaneSlot[] = Array.from({ length: 4 }, (_, i) => {
    const role = projectRoles[i % Math.max(1, projectRoles.length)];
    return {
      projectId,
      roleId: role?.id ?? fallbackRoleId,
      kind: inferPaneKind(role),
    };
  });

  return {
    count: projectRoles.length > 1 ? 2 : 1,
    panes,
  };
}

export function encodeTargetId(projectId: string, roleId: string): string {
  return `${projectId}:${roleId}`;
}

export function parseTargetId(
  targetId: string,
  fallbackProjectId: string,
  fallbackRoleId: string,
): [string, string] {
  const idx = targetId.indexOf(":");
  if (idx === -1) return [fallbackProjectId, targetId || fallbackRoleId];
  return [
    targetId.slice(0, idx) || fallbackProjectId,
    targetId.slice(idx + 1) || fallbackRoleId,
  ];
}

export function swapPaneTarget(
  panes: PaneSlot[],
  paneIndex: number,
  nextProjectId: string,
  nextRoleId: string,
  roles: Role[],
): PaneSlot[] {
  const nextRole = roles.find(
    (r) => r.id === nextRoleId && r.projectId === nextProjectId,
  );
  const nextSlot: PaneSlot = {
    projectId: nextProjectId,
    roleId: nextRoleId,
    kind: inferPaneKind(nextRole),
  };

  const next = panes.map((p) => ({ ...p }));
  const otherIndex = next.findIndex(
    (p, idx) =>
      idx !== paneIndex &&
      p.projectId === nextProjectId &&
      p.roleId === nextRoleId,
  );
  if (otherIndex !== -1 && next[paneIndex]) {
    next[otherIndex] = { ...next[paneIndex]! };
  }
  next[paneIndex] = nextSlot;
  return next;
}

export function findSessionForPane(
  sessions: Session[],
  projectId: string,
  roleId: string,
): Session | null {
  const matching = sessions.filter(
    (s) => s.projectId === projectId && s.roleId === roleId,
  );
  if (matching.length === 0) return null;
  const active = matching.find(
    (s) =>
      s.state === "running" ||
      s.state === "starting" ||
      s.state === "waiting" ||
      s.state === "queued",
  );
  return active ?? matching[matching.length - 1] ?? null;
}

export function isSessionMissingOrStopped(session: Session | null): boolean {
  if (!session) return true;
  return (
    session.state === "failed" ||
    session.state === "interrupted" ||
    session.state === "cancelled" ||
    session.state === "succeeded" ||
    session.state === "unknown"
  );
}

export function findCurrentTaskForRole(
  tasks: Task[],
  projectId: string,
  roleId: string,
): Task | null {
  const roleTasks = tasks.filter(
    (t) => t.projectId === projectId && t.owner === roleId,
  );
  const priority: Task["status"][] = [
    "running",
    "waiting",
    "review",
    "blocked",
    "ready",
    "draft",
    "accepted",
  ];
  for (const status of priority) {
    const found = roleTasks.find((t) => t.status === status);
    if (found) return found;
  }
  return null;
}

export function isMultiLinePaste(text: string): boolean {
  return /[\r\n]/.test(text);
}

export function buildLayoutSavePayload(
  projectId: string,
  revision: number,
  layout: ProjectTerminalLayout,
  requestId: string,
) {
  return {
    requestId,
    id: projectId,
    revision,
    panes: layout.panes.slice(0, layout.count).map((p) => ({
      kind: p.kind,
      targetId: encodeTargetId(p.projectId, p.roleId),
    })),
  };
}

export function buildProjectRoleGroups(
  projects: Project[],
  roles: Role[],
): Array<{ project: Project; roles: Role[] }> {
  return projects.map((project) => ({
    project,
    roles: roles.filter((r) => r.projectId === project.id),
  }));
}
