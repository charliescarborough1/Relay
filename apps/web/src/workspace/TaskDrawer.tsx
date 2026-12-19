import { useState, type FormEvent } from "react";
import type { Transport } from "@relay/contracts";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import {
  RunPanel,
  canMarkTaskCompleted,
  type Attempt,
  type Run,
} from "../runs/index.ts";
import { deriveBlockedCauses } from "../plans/index.ts";
import {
  TASK_STATUS_LABELS,
  YOU_OWNER,
  canTransitionTask,
  taskStateIcon,
  type Decision,
  type Message,
  type Plan,
  type ProviderAvailability,
  type Role,
  type Task,
} from "./state.ts";

export function TaskDrawer({
  open,
  task,
  allTasks,
  roles,
  messages,
  runs = [],
  attempts = [],
  decisions = [],
  plans = [],
  leadRole,
  providers = [],
  client,
  busy,
  onClose,
  onSelectTask,
  onChangeOwner,
  onTakeOver,
  onReturnToLead,
  onChangeStatus,
  onReview,
  onSendMessage,
  onResolveDecision,
  onMutated,
}: {
  open: boolean;
  task: Task | null;
  allTasks: Task[];
  roles: Role[];
  messages: Message[];
  runs?: Run[];
  attempts?: Attempt[];
  decisions?: Decision[];
  plans?: Plan[];
  leadRole?: Role;
  providers?: ProviderAvailability[];
  client?: Transport;
  busy: boolean;
  onClose: () => void;
  onSelectTask: (taskId: string) => void;
  onChangeOwner: (task: Task, ownerId: string) => Promise<void> | void;
  onTakeOver: (task: Task) => Promise<void> | void;
  onReturnToLead?: (task: Task) => Promise<void> | void;
  onChangeStatus: (task: Task, next: Task["status"]) => Promise<void> | void;
  onReview: (task: Task, result: "accept" | "changes") => Promise<void> | void;
  onSendMessage: (task: Task, body: string) => Promise<void> | void;
  onResolveDecision?: (
    decision: Decision,
    response: "grant" | "deny",
  ) => Promise<void> | void;
  onMutated?: () => Promise<void> | void;
}) {
  const [note, setNote] = useState("");

  if (!task) return null;

  const { icon, tone } = taskStateIcon(task.status);
  const taskMessages = messages.filter((m) => m.taskId === task.id);
  const predecessors = task.predecessors
    .map((id) => allTasks.find((t) => t.id === id))
    .filter((t): t is Task => Boolean(t));
  const unresolvedDeps = predecessors.filter((t) => t.status !== "accepted");
  const ownerRole = roles.find((r) => r.id === task.owner);
  const isOwnedByUser = task.owner === YOU_OWNER;
  const completionGate = canMarkTaskCompleted(task, decisions, attempts);
  const blockedCauses = deriveBlockedCauses(task, allTasks, plans, runs);

  async function handlePost(e: FormEvent) {
    e.preventDefault();
    const trimmed = note.trim();
    if (!trimmed || !task) return;
    await onSendMessage(task, trimmed);
    setNote("");
  }

  return (
    <Dialog open={open} title={task.title} drawer onClose={onClose}>
      <p className="relay-flex">
        <Icon name={icon} className={tone} />
        <span>{TASK_STATUS_LABELS[task.status]}</span>
      </p>

      <label>
        Assigned to
        <select
          aria-label="Assigned to"
          value={task.owner}
          disabled={busy}
          onChange={(e) => onChangeOwner(task, e.target.value)}
        >
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
          <option value={YOU_OWNER}>You</option>
        </select>
      </label>

      <div className="relay-actions">
        {!isOwnedByUser && task.status !== "accepted" && (
          <button
            type="button"
            className="relay-outline"
            disabled={busy}
            onClick={() => onTakeOver(task)}
          >
            Take over
          </button>
        )}

        {onReturnToLead &&
          leadRole &&
          task.owner !== leadRole.id &&
          task.status !== "accepted" && (
            <button
              type="button"
              className="relay-outline"
              disabled={busy}
              onClick={() => void onReturnToLead(task)}
            >
              Return to lead
            </button>
          )}

        {task.status === "ready" && canTransitionTask(task, "running") && (
          <button
            type="button"
            className="relay-primary"
            disabled={busy || unresolvedDeps.length > 0}
            onClick={() => onChangeStatus(task, "running")}
          >
            Start
          </button>
        )}

        {task.status === "running" && canTransitionTask(task, "blocked") && (
          <button
            type="button"
            className="relay-outline"
            disabled={busy}
            onClick={() => onChangeStatus(task, "blocked")}
          >
            Pause
          </button>
        )}

        {task.status === "running" && canTransitionTask(task, "review") && (
          <button
            type="button"
            className="relay-primary"
            disabled={busy}
            onClick={() => onChangeStatus(task, "review")}
          >
            Submit for review
          </button>
        )}

        {task.status === "blocked" && canTransitionTask(task, "ready") && (
          <button
            type="button"
            className="relay-primary"
            disabled={busy || unresolvedDeps.length > 0}
            onClick={() => onChangeStatus(task, "ready")}
          >
            Resume
          </button>
        )}

        {task.status === "review" && (
          <>
            <button
              type="button"
              className="relay-outline"
              disabled={busy}
              onClick={() => onReview(task, "changes")}
            >
              Request changes
            </button>
            <button
              type="button"
              className="relay-primary"
              disabled={busy}
              onClick={() => onReview(task, "accept")}
            >
              Accept
            </button>
          </>
        )}

        {task.execution === "manual" &&
          isOwnedByUser &&
          task.status !== "accepted" &&
          task.status !== "cancelled" &&
          canTransitionTask(task, "accepted", "complete", YOU_OWNER) && (
            <button
              type="button"
              className="relay-primary"
              disabled={busy || !completionGate.allowed}
              title={completionGate.reason}
              onClick={() => onChangeStatus(task, "accepted")}
            >
              Complete
            </button>
          )}
      </div>

      {blockedCauses.length > 0 && (
        <div className="relay-blocked-reason" data-testid="blocked-causes">
          <strong>Blocked:</strong> {blockedCauses.join(" ")}
        </div>
      )}

      {!completionGate.allowed && (
        <p className="relay-gate-note" data-testid="completion-gate-note">
          {completionGate.reason}
        </p>
      )}

      {client && (
        <RunPanel
          client={client}
          task={task}
          runs={runs}
          attempts={attempts}
          decisions={decisions}
          roles={roles}
          providers={providers}
          busy={busy}
          onMutated={() => onMutated?.()}
          onResolveDecision={(d, resp) =>
            onResolveDecision ? onResolveDecision(d, resp) : undefined
          }
        />
      )}

      {unresolvedDeps.length > 0 && (
        <>
          <h3>Waiting for</h3>
          {unresolvedDeps.map((dep) => (
            <button
              key={dep.id}
              type="button"
              className="relay-row"
              onClick={() => onSelectTask(dep.id)}
            >
              <span className="relay-grow">{dep.title}</span>
              <Icon name="next" />
            </button>
          ))}
        </>
      )}

      {task.criteria.length > 0 && (
        <>
          <h3>Acceptance criteria</h3>
          <div className="relay-list">
            {task.criteria.map((c, idx) => (
              <div key={idx} className="relay-entry">
                {c}
              </div>
            ))}
          </div>
        </>
      )}

      <h3>Task thread</h3>
      {taskMessages.length === 0 ? (
        <p className="muted">No messages yet.</p>
      ) : (
        taskMessages.map((m) => (
          <div key={m.id} className="relay-entry">
            <small>
              <b>{m.author === YOU_OWNER ? "You" : m.author}</b> · {m.delivery}
            </small>
            {m.body}
          </div>
        ))
      )}

      <form onSubmit={handlePost}>
        <label>
          {isOwnedByUser
            ? "Add a note"
            : `Message ${ownerRole?.name ?? task.owner}`}
          <textarea
            required
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Add context or change direction…"
          />
        </label>
        <div className="relay-actions">
          <small>Delivery tracked per attempt</small>
          <button
            type="submit"
            className="relay-primary relay-push"
            disabled={busy || !note.trim()}
          >
            Post
          </button>
        </div>
      </form>
    </Dialog>
  );
}
