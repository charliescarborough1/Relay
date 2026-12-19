import type { z } from "zod";
import { task, taskState, processState, decision } from "./records.ts";
type TaskState = z.infer<typeof taskState>;
type State = z.infer<typeof processState>;
const transitions: Record<TaskState, TaskState[]> = {
  draft: ["ready", "blocked", "cancelled"],
  blocked: ["ready", "cancelled"],
  ready: ["running", "blocked", "cancelled"],
  running: ["waiting", "review", "blocked", "cancelled"],
  waiting: ["running", "blocked", "cancelled"],
  review: ["ready", "accepted", "cancelled"],
  accepted: [],
  cancelled: [],
};
export function transition(
  current: z.infer<typeof task>,
  next: TaskState,
  action: "update" | "approve" | "complete" | "exit" = "update",
  actor?: string,
) {
  const manual =
    current.execution === "manual" &&
    current.owner === actor &&
    action === "complete" &&
    ["ready", "running", "review"].includes(current.status);
  const valid =
    next === "accepted"
      ? manual || (current.status === "review" && action === "approve")
      : transitions[current.status].includes(next);
  if (!valid) throw Error("Invalid task transition");
  return task.parse({
    ...current,
    status: next,
    revision: current.revision + 1,
  });
}
const lifecycle: Record<State, State[]> = {
  queued: ["starting", "cancelled", "failed"],
  starting: ["running", "failed", "interrupted", "unknown", "stopping"],
  running: [
    "waiting",
    "stopping",
    "succeeded",
    "failed",
    "unknown",
    "interrupted",
  ],
  waiting: ["running", "stopping", "failed", "interrupted", "unknown"],
  stopping: ["cancelled", "interrupted", "failed", "unknown"],
  succeeded: [],
  failed: [],
  interrupted: [],
  cancelled: [],
  unknown: [],
};
export function transitionProcess(from: State, to: State) {
  if (!lifecycle[from].includes(to)) throw Error("Invalid process transition");
  return to;
}
export function resolveDecision(
  d: z.infer<typeof decision>,
  request: import("./api.ts").Input<"POST /decisions/{id}/resolve">,
  seq: number,
  now = Date.now(),
) {
  if (
    d.response !== null ||
    d.id !== request.id ||
    d.revision !== request.revision ||
    d.attemptId !== request.attemptId ||
    d.actionDigest !== request.actionDigest ||
    Date.parse(d.expiresAt) <= now
  )
    throw Error("Invalid decision");
  return decision.parse({
    ...d,
    response: request.response,
    resolvingEvent: seq,
    revision: d.revision + 1,
  });
}
