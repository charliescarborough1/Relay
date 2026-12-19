import type { Output, Snapshot } from "@relay/contracts";
import type { Decision, ProviderAvailability, Role, Task } from "../workspace/state.ts";

export type Run = Snapshot["runs"][number];
export type Attempt = Snapshot["attempts"][number];
export type Artifact = Output<"GET /runs/{id}/artifacts">[number];
export type RunAction = "interrupt" | "cancel" | "resume" | "steer" | "takeover";

export interface CapabilityGate {
  allowed: boolean;
  reason?: string;
}

export interface RunControlGates {
  start: CapabilityGate;
  interrupt: CapabilityGate;
  cancel: CapabilityGate;
  resume: CapabilityGate;
  steer: CapabilityGate;
  takeover: CapabilityGate;
}

export interface RunSummary {
  run: Run | null;
  attempt: Attempt | null;
  provider: string;
  model: string;
  scope: string[];
  stateLabel: string;
  usageLabel: string;
  pendingDecision: Decision | null;
}

const ACTIVE_PROCESS_STATES = new Set([
  "queued",
  "starting",
  "running",
  "waiting",
  "stopping",
]);

export function isProcessActive(state: Run["state"] | undefined): boolean {
  return state ? ACTIVE_PROCESS_STATES.has(state) : false;
}

export function findTaskRunAndAttempt(
  task: Task,
  runs: Run[],
  attempts: Attempt[],
): { run: Run | null; attempt: Attempt | null } {
  const attemptById = task.currentAttemptId
    ? attempts.find((a) => a.id === task.currentAttemptId) ?? null
    : null;
  const taskRuns = runs.filter((r) => r.taskId === task.id);
  const run =
    (attemptById
      ? taskRuns.find((r) => r.id === attemptById.runId) ?? null
      : null) ??
    taskRuns[taskRuns.length - 1] ??
    null;
  const attempt =
    attemptById ??
    (run
      ? attempts.find((a) => a.id === run.attemptIds[run.attemptIds.length - 1]) ??
        null
      : null);
  return { run, attempt };
}

export function findTaskForDecision(
  decision: Decision,
  attempts: Attempt[],
  tasks: Task[],
): Task | null {
  const attempt = attempts.find((a) => a.id === decision.attemptId);
  if (!attempt) return null;
  return tasks.find((t) => t.id === attempt.taskId) ?? null;
}

export function deriveRunSummary(
  task: Task,
  runs: Run[],
  attempts: Attempt[],
  decisions: Decision[],
  roles: Role[],
): RunSummary {
  const { run, attempt } = findTaskRunAndAttempt(task, runs, attempts);
  const role = roles.find((r) => r.id === task.owner);
  const provider =
    attempt?.roleVersion.provider ?? role?.provider ?? "manual";
  const model = attempt?.roleVersion.model ?? role?.model ?? "default";
  const pendingDecision =
    decisions.find(
      (d) => d.response === null && attempt && d.attemptId === attempt.id,
    ) ?? null;

  const tokens = attempt?.usage.tokens;
  const cost = attempt?.usage.cost;
  const usageLabel = attempt
    ? `${tokens !== null && tokens !== undefined ? `${tokens} tokens` : "Tokens unknown"} · ${
        cost !== null && cost !== undefined ? `$${cost.toFixed(4)}` : "Cost unknown"
      }`
    : "No usage recorded";

  return {
    run,
    attempt,
    provider,
    model,
    scope: task.scope,
    stateLabel: attempt?.state ?? run?.state ?? "idle",
    usageLabel,
    pendingDecision,
  };
}

export function canMarkTaskCompleted(
  task: Task,
  decisions: Decision[],
  attempts: Attempt[],
): CapabilityGate {
  if (task.status === "review") {
    return {
      allowed: false,
      reason:
        "A review is pending. Accept or request changes in review before completing.",
    };
  }
  const hasOpenDecision = decisions.some((d) => {
    if (d.response !== null) return false;
    const att = attempts.find((a) => a.id === d.attemptId);
    return att?.taskId === task.id;
  });
  if (hasOpenDecision) {
    return {
      allowed: false,
      reason: "Resolve pending approval decisions before completing this task.",
    };
  }
  return { allowed: true };
}

export function getRunControlGates(
  task: Task,
  run: Run | null,
  attempt: Attempt | null,
  role: Role | undefined,
  providers: ProviderAvailability[],
): RunControlGates {
  const providerId = attempt?.roleVersion.provider ?? role?.provider ?? "manual";
  const providerInfo = providers.find((p) => p.provider === providerId);
  const caps =
    attempt?.roleVersion.capabilities ??
    providerInfo?.capabilities ??
    role?.capabilities;
  const providerAvailable =
    providerId === "manual" || providerId === "fake"
      ? true
      : Boolean(providerInfo?.available);
  const active = isProcessActive(run?.state);

  return {
    start:
      active
        ? { allowed: false, reason: "A run is already active for this task." }
        : !providerAvailable
          ? {
              allowed: false,
              reason:
                providerInfo?.reason ??
                `Provider "${providerId}" is unavailable. Configure it before starting a run.`,
            }
          : { allowed: true },
    interrupt: !run || !active
      ? { allowed: false, reason: "No active run to interrupt." }
      : caps && !caps.interrupt
        ? {
            allowed: false,
            reason: `Provider "${providerId}" does not support interrupting a turn.`,
          }
        : { allowed: true },
    cancel: !run || !active
      ? { allowed: false, reason: "No active run to cancel." }
      : { allowed: true },
    resume:
      !run || active
        ? { allowed: false, reason: "Only a paused or interrupted run can be resumed." }
        : caps && !caps.resume
          ? {
              allowed: false,
              reason: `Provider "${providerId}" does not support resuming this attempt.`,
            }
          : { allowed: true },
    steer:
      !run || !active
        ? { allowed: false, reason: "Start or resume a run before steering." }
        : caps && !caps.steer
          ? {
              allowed: false,
              reason: `Provider "${providerId}" does not support mid-turn steering.`,
            }
          : { allowed: true },
    takeover: !run
      ? { allowed: false, reason: "No active run to take over." }
      : { allowed: true },
  };
}
