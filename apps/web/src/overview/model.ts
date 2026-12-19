import type { Snapshot } from "@relay/contracts";
import type { IconName } from "../ui/icons.tsx";
import type { Decision, Project, Task } from "../workspace/state.ts";

export const STATUS_ORDER = [
  "Needs input",
  "In progress",
  "Blocked",
  "Paused",
  "Queued",
  "Complete",
  "No tasks",
] as const;

export type OverviewStatus = (typeof STATUS_ORDER)[number];

export const STATUS_META: Record<
  OverviewStatus,
  { icon: IconName; tone: string }
> = {
  "Needs input": { icon: "question", tone: "question" },
  "In progress": { icon: "working", tone: "working" },
  Blocked: { icon: "pause", tone: "blocked" },
  Paused: { icon: "pause", tone: "blocked" },
  Queued: { icon: "queued", tone: "" },
  Complete: { icon: "done", tone: "done" },
  "No tasks": { icon: "folder", tone: "" },
};

export interface ProjectSummary {
  project: Project;
  status: OverviewStatus;
  done: number;
  total: number;
  percent: number;
  subtitle: string;
  lastWorkLabel: string;
  unavailable: boolean;
}

export function deriveProjectStatus(
  project: Project,
  tasks: Task[],
  decisions: Decision[],
  plans: Snapshot["plans"] = [],
): OverviewStatus {
  const hasOpenDecision = decisions.some(
    (d) =>
      d.projectId === project.id &&
      d.response === null &&
      Date.parse(d.expiresAt) > Date.now(),
  );
  if (hasOpenDecision) return "Needs input";

  const active = tasks.filter(
    (t) => t.projectId === project.id && t.status !== "cancelled",
  );
  if (active.some((t) => t.status === "waiting" || t.status === "review"))
    return "Needs input";

  if (active.some((t) => t.status === "running")) {
    return "In progress";
  }
  if (active.some((t) => t.status === "blocked")) return "Blocked";
  if (plans.some((p) => p.projectId === project.id && p.status === "paused"))
    return "Paused";
  if (!active.length) return "No tasks";
  if (active.some((t) => t.status === "ready" || t.status === "draft")) {
    return "Queued";
  }
  if (active.every((t) => t.status === "accepted")) return "Complete";
  return "Queued";
}

export function formatLastWorkLabel(
  project: Project,
  lastWorkAt?: string,
): string {
  if (lastWorkAt) {
    const parsed = new Date(lastWorkAt);
    if (!Number.isNaN(parsed.getTime())) {
      return `Work ${parsed.toISOString().slice(0, 10)}`;
    }
  }
  if (project.lastMeaningfulEvent !== null) {
    return `Work rev #${project.lastMeaningfulEvent}`;
  }
  return "No work recorded";
}

export function buildProjectSummaries(
  snap: Snapshot,
  query: string,
  statusFilter: string,
  lastWorkDates: Record<string, string> = {},
): ProjectSummary[] {
  const q = query.trim().toLowerCase();

  return snap.projects
    .map((project) => {
      const projectTasks = snap.tasks.filter(
        (t) => t.projectId === project.id && t.status !== "cancelled",
      );
      const status = deriveProjectStatus(
        project,
        snap.tasks,
        snap.decisions,
        snap.plans,
      );
      const done = projectTasks.filter((t) => t.status === "accepted").length;
      const total = projectTasks.length;
      const percent = total > 0 ? Math.round((done * 100) / total) : 0;

      const openDecision = snap.decisions.find(
        (d) =>
          d.projectId === project.id &&
          d.response === null &&
          Date.parse(d.expiresAt) > Date.now(),
      );
      const nextTask =
        projectTasks.find((t) => t.status === "running") ??
        projectTasks.find((t) => t.status !== "accepted");

      const subtitle =
        project.manualNote ||
        (openDecision ? "Review pending decision" : "") ||
        nextTask?.title ||
        (total > 0 ? "All tasks complete" : "Add your first task");

      const lastWorkLabel = formatLastWorkLabel(
        project,
        lastWorkDates[project.id],
      );

      return {
        project,
        hasDecision: !!openDecision,
        status,
        done,
        total,
        percent,
        subtitle,
        lastWorkLabel,
        unavailable:
          project.source.kind !== "bookmark" && !project.source.available,
        searchable: [
          project.name,
          project.manualNote,
          project.source.canonicalFolder ?? "",
          project.source.url ?? "",
          project.source.repoIdentity ?? "",
          ...projectTasks.map((t) => t.title),
        ],
      };
    })
    .filter(({ status, searchable }) => {
      if (statusFilter && status !== statusFilter) return false;
      if (!q) return true;
      return searchable.some((value) => value.toLowerCase().includes(q));
    })
    .sort((a, b) => {
      if (a.hasDecision !== b.hasDecision) return a.hasDecision ? -1 : 1;
      const rankDiff =
        STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
      if (rankDiff !== 0) return rankDiff;
      const evA = a.project.lastMeaningfulEvent ?? -1;
      const evB = b.project.lastMeaningfulEvent ?? -1;
      if (evA !== evB) return evB - evA;
      return a.project.name.localeCompare(b.project.name);
    })
    .map(
      ({ searchable: _searchable, hasDecision: _hasDecision, ...summary }) =>
        summary,
    );
}
