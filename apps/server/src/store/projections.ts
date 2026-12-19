import type { z } from "zod";
import type { attempt, decision, plan, project, task } from "@relay/contracts";

export type ProjectStatus =
  | "needs_input"
  | "in_progress"
  | "blocked"
  | "paused"
  | "queued"
  | "complete"
  | "no_tasks";

const priority: ProjectStatus[] = [
  "needs_input",
  "in_progress",
  "blocked",
  "paused",
  "queued",
  "complete",
  "no_tasks",
];

export function summarize(
  records: {
    project: z.infer<typeof project>;
    tasks: z.infer<typeof task>[];
    plans: z.infer<typeof plan>[];
    decisions: z.infer<typeof decision>[];
    attempts: z.infer<typeof attempt>[];
  },
  now: number,
) {
  const { project: item, tasks, plans, decisions, attempts } = records;
  const counted = tasks.filter((t) => t.status !== "cancelled");
  const completed = counted.filter((t) => t.status === "accepted").length;
  const count = (status: string) =>
    counted.filter((t) => t.status === status).length;
  const needsInput = {
    decisions: decisions.filter(
      (d) => d.response === null && Date.parse(d.expiresAt) > now,
    ).length,
    waiting: count("waiting"),
    reviews: count("review"),
  };
  const failedAttempts = counted
    .filter((t) => t.status !== "accepted")
    .flatMap((t) => {
      const current = attempts.find((a) => a.id === t.currentAttemptId);
      return current &&
        ["failed", "interrupted", "unknown"].includes(current.state)
        ? [current.id]
        : [];
    });
  const status: ProjectStatus =
    needsInput.decisions + needsInput.waiting + needsInput.reviews > 0
      ? "needs_input"
      : count("running")
        ? "in_progress"
        : count("blocked")
          ? "blocked"
          : plans.some((p) => p.status === "paused")
            ? "paused"
            : count("ready") + count("draft")
              ? "queued"
              : counted.length
                ? "complete"
                : "no_tasks";
  return {
    projectId: item.id,
    status,
    completed,
    total: counted.length,
    needsInput,
    folderUnavailable:
      item.source.kind !== "bookmark" && !item.source.available,
    failedAttempts,
    lastMeaningfulEvent: item.lastMeaningfulEvent,
  };
}

export type ProjectSummary = ReturnType<typeof summarize>;

/** Decisions first, then by the status priority, then most recent activity. */
export function bySummaryPriority(a: ProjectSummary, b: ProjectSummary) {
  return (
    Number(b.needsInput.decisions > 0) - Number(a.needsInput.decisions > 0) ||
    priority.indexOf(a.status) - priority.indexOf(b.status) ||
    (b.lastMeaningfulEvent ?? 0) - (a.lastMeaningfulEvent ?? 0)
  );
}
