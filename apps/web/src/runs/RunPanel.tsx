import { useEffect, useState, type FormEvent } from "react";
import type { Transport } from "@relay/contracts";
import "./runs.css";
import { Icon } from "../ui/icons.tsx";
import {
  createRequestId,
  type Decision,
  type ProviderAvailability,
  type Role,
  type Task,
} from "../workspace/state.ts";
import {
  deriveRunSummary,
  getRunControlGates,
  type Artifact,
  type Attempt,
  type Run,
  type RunAction,
} from "./model.ts";

export function RunPanel({
  client,
  task,
  runs,
  attempts,
  decisions,
  roles,
  providers,
  busy,
  onMutated,
  onResolveDecision,
}: {
  client: Transport;
  task: Task;
  runs: Run[];
  attempts: Attempt[];
  decisions: Decision[];
  roles: Role[];
  providers: ProviderAvailability[];
  busy: boolean;
  onMutated: () => Promise<void> | void;
  onResolveDecision: (
    decision: Decision,
    response: "grant" | "deny",
  ) => Promise<void> | void;
}) {
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [artifactError, setArtifactError] = useState<string | null>(null);
  const [steerText, setSteerText] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const summary = deriveRunSummary(task, runs, attempts, decisions, roles);
  const role = roles.find((r) => r.id === task.owner);
  const gates = getRunControlGates(
    task,
    summary.run,
    summary.attempt,
    role,
    providers,
  );

  useEffect(() => {
    let active = true;
    const runId = summary.run?.id;
    if (!runId) {
      setArtifacts([]);
      setArtifactError(null);
      return;
    }
    client
      .request("GET /runs/{id}/artifacts", { id: runId })
      .then((items) => {
        if (!active) return;
        setArtifacts(items);
        setArtifactError(null);
      })
      .catch((err) => {
        if (!active) return;
        setArtifacts([]);
        setArtifactError(
          err instanceof Error ? err.message : "Artifacts unavailable.",
        );
      });
    return () => {
      active = false;
    };
  }, [client, summary.run?.id, summary.run?.revision]);

  async function handleStartRun() {
    setSubmitting(true);
    setActionError(null);
    try {
      await client.request("POST /tasks/{id}/runs", {
        requestId: createRequestId("run"),
        id: task.id,
        revision: task.revision,
        execution: task.execution,
      });
      await onMutated();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Could not start run.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRunAction(action: RunAction, context?: string) {
    if (!summary.run) return;
    setSubmitting(true);
    setActionError(null);
    try {
      await client.request("POST /runs/{id}/actions", {
        requestId: createRequestId(`run-${action}`),
        id: summary.run.id,
        revision: summary.run.revision,
        action,
        context,
      });
      if (action === "steer") setSteerText("");
      await onMutated();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : `Action ${action} failed.`,
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSteerSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = steerText.trim();
    if (!trimmed || !gates.steer.allowed) return;
    await handleRunAction("steer", trimmed);
  }

  const disabled = busy || submitting;

  const unsupportedNotes = [
    !gates.start.allowed && !summary.run ? gates.start.reason : null,
    summary.run && !gates.interrupt.allowed && gates.interrupt.reason?.includes("does not support")
      ? gates.interrupt.reason
      : null,
    summary.run && !gates.steer.allowed && gates.steer.reason?.includes("does not support")
      ? gates.steer.reason
      : null,
    summary.run && !gates.resume.allowed && gates.resume.reason?.includes("does not support")
      ? gates.resume.reason
      : null,
  ].filter((x): x is string => Boolean(x));

  return (
    <div className="relay-run-card" data-testid="run-panel">
      <div className="relay-flex">
        <strong className="relay-grow">Run &amp; attempt</strong>
        <small>{summary.stateLabel}</small>
      </div>

      <div className="relay-run-meta">
        <span>
          <strong>Provider:</strong> {summary.provider} ({summary.model})
        </span>
        <span>
          <strong>Scope:</strong>{" "}
          {summary.scope.length > 0 ? summary.scope.join(", ") : "project"}
        </span>
        <span>
          <strong>Usage:</strong> {summary.usageLabel}
        </span>
      </div>

      {actionError && (
        <div className="relay-notice error" role="alert" style={{ marginTop: 10 }}>
          <Icon name="question" />
          <div>{actionError}</div>
        </div>
      )}

      {summary.pendingDecision && (
        <div className="relay-question" style={{ marginTop: 10 }}>
          <Icon name="question" />
          <div className="relay-grow">
            <b>{summary.pendingDecision.actionDigest}</b>
            <p>
              Scope: {summary.pendingDecision.scope.join(", ") || "project"} ·
              Single-use approval
            </p>
            <div className="relay-actions">
              <button
                type="button"
                className="relay-primary"
                disabled={
                  disabled || summary.pendingDecision.response !== null
                }
                onClick={() =>
                  void onResolveDecision(summary.pendingDecision!, "grant")
                }
              >
                Grant
              </button>
              <button
                type="button"
                className="relay-outline"
                disabled={
                  disabled || summary.pendingDecision.response !== null
                }
                onClick={() =>
                  void onResolveDecision(summary.pendingDecision!, "deny")
                }
              >
                Deny
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="relay-actions" style={{ marginTop: 12 }}>
        {!summary.run && (
          <button
            type="button"
            className="relay-primary"
            disabled={disabled || !gates.start.allowed}
            title={gates.start.reason}
            onClick={() => void handleStartRun()}
          >
            Start run
          </button>
        )}

        {summary.run && (
          <>
            <button
              type="button"
              className="relay-outline"
              disabled={disabled || !gates.interrupt.allowed}
              title={gates.interrupt.reason}
              onClick={() => void handleRunAction("interrupt")}
            >
              Interrupt
            </button>
            <button
              type="button"
              className="relay-outline"
              disabled={disabled || !gates.cancel.allowed}
              title={gates.cancel.reason}
              onClick={() => void handleRunAction("cancel")}
            >
              Cancel run
            </button>
            <button
              type="button"
              className="relay-outline"
              disabled={disabled || !gates.resume.allowed}
              title={gates.resume.reason}
              onClick={() => void handleRunAction("resume")}
            >
              Resume
            </button>
          </>
        )}
      </div>

      {unsupportedNotes.length > 0 && (
        <p className="relay-gate-note" data-testid="run-capability-note">
          {unsupportedNotes.join(" ")}
        </p>
      )}

      {summary.run && (
        <form onSubmit={handleSteerSubmit} style={{ marginTop: 10 }}>
          <div className="relay-flex">
            <input
              aria-label="Steer active run"
              className="relay-field relay-grow"
              style={{ padding: "6px 9px" }}
              value={steerText}
              disabled={disabled || !gates.steer.allowed}
              placeholder={
                gates.steer.allowed
                  ? "Steer this run mid-turn…"
                  : gates.steer.reason
              }
              onChange={(e) => setSteerText(e.target.value)}
            />
            <button
              type="submit"
              className="relay-outline"
              disabled={disabled || !gates.steer.allowed || !steerText.trim()}
            >
              Steer
            </button>
          </div>
        </form>
      )}

      {artifactError && <p className="relay-gate-note">{artifactError}</p>}

      {artifacts.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <strong style={{ fontSize: 13 }}>Artifacts &amp; diffs</strong>
          {artifacts.map((art) => (
            <div key={art.id} className="relay-artifact-card">
              <small className="muted">
                {art.kind.toUpperCase()} · {art.contentHash.slice(0, 12)}
              </small>
              {art.kind === "diff" ? (
                <pre className="relay-diff">{art.result}</pre>
              ) : (
                <div style={{ marginTop: 4, whiteSpace: "pre-wrap" }}>
                  {art.result}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
