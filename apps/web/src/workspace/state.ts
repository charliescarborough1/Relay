import {
  transition,
  type Event,
  type Input,
  type Output,
  type Snapshot,
} from "@relay/contracts";
import type { IconName } from "../ui/icons.tsx";

export type Project = Snapshot["projects"][number];
export type Role = Snapshot["roles"][number];
export type Plan = Snapshot["plans"][number];
export type Task = Snapshot["tasks"][number];
export type Decision = Snapshot["decisions"][number];
export type Message = Snapshot["messages"][number];
export type ProviderAvailability = Output<"GET /providers">[number];

export type NavSection = "project" | "inbox" | "all";
export type ProjectTab = "Work" | "Team" | "Activity" | "Terminals";

export interface DraftState {
  text: string;
  route: string; // "auto" | roleId | "you"
}

export interface ActivityEntry {
  id: string;
  actor: string;
  summary: string;
  projectId: string;
  at: string;
  seq?: number;
}

export interface ProviderGuidance {
  provider: string;
  available: boolean;
  reason?: string;
  guidance: string;
}

export const YOU_OWNER = "you";

export const TASK_STATUS_LABELS: Record<Task["status"], string> = {
  draft: "Draft",
  blocked: "Blocked",
  ready: "Ready",
  running: "In progress",
  waiting: "Waiting",
  review: "In review",
  accepted: "Complete",
  cancelled: "Cancelled",
};

export function taskStateIcon(status: Task["status"]): {
  icon: IconName;
  tone: string;
} {
  switch (status) {
    case "running":
      return { icon: "working", tone: "working" };
    case "waiting":
      return { icon: "question", tone: "working" };
    case "review":
      return { icon: "review", tone: "working" };
    case "accepted":
      return { icon: "done", tone: "done" };
    case "blocked":
      return { icon: "pause", tone: "blocked" };
    case "cancelled":
      return { icon: "close", tone: "" };
    case "draft":
    case "ready":
    default:
      return { icon: "queued", tone: "" };
  }
}

export function roleIcon(roleName: string): IconName {
  const lower = roleName.toLowerCase();
  if (lower.includes("lead")) return "lead";
  if (lower.includes("design") || lower.includes("ui")) return "design";
  if (lower.includes("review") || lower.includes("qa")) return "review";
  if (lower.includes("engineer") || lower.includes("dev") || lower.includes("code"))
    return "code";
  return "person";
}

export function projectIcon(project: Project): IconName {
  const lower = project.name.toLowerCase();
  if (lower.includes("inventory")) return "cube";
  if (lower.includes("forecast") || lower.includes("sales")) return "chart";
  if (lower.includes("home")) return "home";
  if (lower.includes("beat") || lower.includes("audio")) return "wave";
  return "folder";
}

export function getProviderGuidance(
  providers: ProviderAvailability[],
  providerId: string,
): ProviderGuidance {
  if (providerId === "manual" || providerId === YOU_OWNER) {
    return {
      provider: providerId,
      available: true,
      guidance: "Manual tasks are completed directly by you without a model provider.",
    };
  }
  const match = providers.find((p) => p.provider === providerId);
  if (!match) {
    return {
      provider: providerId,
      available: false,
      reason: "Provider is not configured in this Relay instance.",
      guidance: `Configure "${providerId}" locally (credentials or local runtime) before running automated tasks, or switch this role to Manual.`,
    };
  }
  if (!match.available) {
    return {
      provider: providerId,
      available: false,
      reason: match.reason ?? "Provider unavailable.",
      guidance: `${match.reason ? `${match.reason} ` : ""}Check your local ${providerId} installation, authentication, or switch to an available provider.`,
    };
  }
  return {
    provider: providerId,
    available: true,
    guidance: `${providerId} is available.`,
  };
}

export function findLeadRole(
  roles: Role[],
  leadRoleId?: string | null,
): Role | undefined {
  if (leadRoleId) {
    const explicit = roles.find((r) => r.id === leadRoleId);
    if (explicit) return explicit;
  }
  return (
    roles.find((r) => r.name.toLowerCase().includes("lead")) ?? roles[0]
  );
}

export function getDraft(
  drafts: Record<string, DraftState>,
  projectId: string | null,
): DraftState {
  if (!projectId) return { text: "", route: "auto" };
  return drafts[projectId] ?? { text: "", route: "auto" };
}

export function setDraft(
  drafts: Record<string, DraftState>,
  projectId: string,
  patch: Partial<DraftState>,
): Record<string, DraftState> {
  const prev = getDraft(drafts, projectId);
  return {
    ...drafts,
    [projectId]: {
      text: patch.text !== undefined ? patch.text : prev.text,
      route: patch.route !== undefined ? patch.route : prev.route,
    },
  };
}

export function buildTaskTakeoverPatch(
  task: Task,
  requestId: string,
): Input<"PATCH /tasks/{id}"> {
  return {
    requestId,
    id: task.id,
    revision: task.revision,
    changes: {
      owner: YOU_OWNER,
    },
  };
}

export function canTransitionTask(
  current: Task,
  next: Task["status"],
  action: "update" | "approve" | "complete" | "exit" = "update",
  actor?: string,
): boolean {
  try {
    transition(current, next, action, actor);
    return true;
  } catch {
    return false;
  }
}

export function createRequestId(prefix = "req"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function deriveInitialActivity(snapshot: Snapshot): ActivityEntry[] {
  const entries: ActivityEntry[] = [];
  for (const msg of snapshot.messages) {
    const task = snapshot.tasks.find((t) => t.id === msg.taskId);
    if (!task) continue;
    entries.push({
      id: `msg-${msg.id}`,
      actor: msg.author === YOU_OWNER ? "You" : msg.author,
      summary: `${task.title}: ${msg.body}`,
      projectId: task.projectId,
      at: msg.at,
    });
  }
  return entries.sort((a, b) => (a.at < b.at ? 1 : -1));
}

export function formatEventActivity(event: Event): ActivityEntry {
  return {
    id: `evt-${event.seq}`,
    actor: event.data.author ?? "System",
    summary: event.data.summary,
    projectId: event.projectId,
    at: event.at,
    seq: event.seq,
  };
}

export const PROJECT_ORDER_STORAGE_KEY = "relay.sidebar.projectOrder";
export const PAUSED_PROJECTS_STORAGE_KEY = "relay.sidebar.pausedProjects";

export function loadStoredStringList(key: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
  } catch {
    return [];
  }
}

export function saveStoredStringList(key: string, values: string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(values));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export function orderProjects(projects: Project[], order: string[]): Project[] {
  if (order.length === 0 || projects.length <= 1) return projects;
  const rank = new Map<string, number>();
  order.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx);
  });
  return [...projects].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

export function reorderProjectIds(
  projects: Project[],
  currentOrder: string[],
  draggedId: string,
  targetId: string,
  position: "before" | "after" = "before",
): string[] {
  const orderedIds = orderProjects(projects, currentOrder).map((p) => p.id);
  if (draggedId === targetId) return orderedIds;
  const fromIdx = orderedIds.indexOf(draggedId);
  if (fromIdx === -1 || !orderedIds.includes(targetId)) return orderedIds;
  const withoutDragged = orderedIds.filter((id) => id !== draggedId);
  const targetIdx = withoutDragged.indexOf(targetId);
  const insertAt = position === "after" ? targetIdx + 1 : targetIdx;
  withoutDragged.splice(insertAt, 0, draggedId);
  return withoutDragged;
}

export function toggleStringInList(list: string[], value: string): string[] {
  return list.includes(value)
    ? list.filter((item) => item !== value)
    : [...list, value];
}
