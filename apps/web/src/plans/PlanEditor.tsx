import { useEffect, useMemo, useState, type FormEvent } from "react";
import "./plans.css";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import {
  YOU_OWNER,
  createRequestId,
  type Plan,
  type Role,
} from "../workspace/state.ts";
import {
  applyDelegationMode,
  computePlanFingerprint,
  createDefaultHybridPlan,
  evaluateDelegationClient,
  validatePlanSteps,
  type DelegationRecommendation,
  type PlanStepDraft,
} from "./model.ts";

export function PlanEditor({
  open,
  initialPlan,
  initialObjective,
  roles,
  leadRole,
  activeRoleIds = [],
  busy,
  onClose,
  onReject,
  onApprove,
  onSaveDraft,
  onRetry,
}: {
  open: boolean;
  initialPlan?: Plan | null;
  initialObjective: string;
  roles: Role[];
  leadRole?: Role;
  activeRoleIds?: string[];
  busy: boolean;
  onClose: () => void;
  onReject: (plan?: Plan | null) => Promise<void> | void;
  onApprove: (payload: {
    plan?: Plan | null;
    objective: string;
    steps: PlanStepDraft[];
    fingerprint: string;
    leadRoleId?: string | null;
    delegationMode?: "single" | "parallel";
    recommendation?: DelegationRecommendation;
    dispatch?: boolean;
    sendToInteractivePanes?: boolean;
  }) => Promise<void> | void;
  onSaveDraft?: (payload: {
    plan?: Plan | null;
    objective: string;
    steps: PlanStepDraft[];
    leadRoleId?: string | null;
    delegationMode?: "single" | "parallel";
    recommendation?: DelegationRecommendation;
  }) => Promise<void> | void;
  onRetry?: (payload: {
    plan?: Plan | null;
    objective: string;
    feedback?: string;
    delegationMode: "auto" | "single" | "parallel";
    leadRoleId?: string;
  }) => Promise<void> | void;
}) {
  const [objective, setObjective] = useState(initialObjective);
  const [selectedLeadId, setSelectedLeadId] = useState<string>(
    initialPlan?.leadRoleId ?? leadRole?.id ?? roles[0]?.id ?? "",
  );
  const [delegationMode, setDelegationMode] = useState<"single" | "parallel">(
    initialPlan?.delegationMode ?? (roles.length > 1 ? "parallel" : "single"),
  );
  const [retryFeedback, setRetryFeedback] = useState("");
  const [dispatchNow, setDispatchNow] = useState(true);
  const [steps, setSteps] = useState<PlanStepDraft[]>(() =>
    initialPlan
      ? initialPlan.steps.map((s) => ({
          id: s.id,
          title: s.title,
          owner: s.owner,
          criteria: [...s.criteria],
          predecessors: [...s.predecessors],
          scope: [...s.scope],
          outputs: [...s.outputs],
        }))
      : createDefaultHybridPlan(initialObjective, roles, leadRole),
  );

  useEffect(() => {
    if (!open) return;
    setRetryFeedback("");
    setDispatchNow(true);
    if (initialPlan) {
      setObjective(initialPlan.objective);
      setSelectedLeadId(
        initialPlan.leadRoleId ?? leadRole?.id ?? roles[0]?.id ?? "",
      );
      setDelegationMode(
        initialPlan.delegationMode ??
          (new Set(initialPlan.steps.map((s) => s.owner)).size > 1
            ? "parallel"
            : "single"),
      );
      setSteps(
        initialPlan.steps.map((s) => ({
          id: s.id,
          title: s.title,
          owner: s.owner,
          criteria: [...s.criteria],
          predecessors: [...s.predecessors],
          scope: [...s.scope],
          outputs: [...s.outputs],
        })),
      );
    } else {
      setObjective(initialObjective);
      setSelectedLeadId(leadRole?.id ?? roles[0]?.id ?? "");
      setDelegationMode(roles.length > 1 ? "parallel" : "single");
      setSteps(createDefaultHybridPlan(initialObjective, roles, leadRole));
    }
  }, [open, initialPlan, initialObjective, roles, leadRole]);

  const effectiveLead = useMemo(
    () => roles.find((r) => r.id === selectedLeadId) ?? leadRole,
    [roles, selectedLeadId, leadRole],
  );

  const validation = useMemo(
    () => validatePlanSteps(steps, roles),
    [steps, roles],
  );

  const fingerprint = useMemo(
    () => computePlanFingerprint(objective, steps),
    [objective, steps],
  );

  const recommendation = useMemo(
    () =>
      evaluateDelegationClient({
        objective,
        steps,
        roles,
        activeRoleIds,
      }),
    [objective, steps, roles, activeRoleIds],
  );

  const multipleAgentsAvailable =
    roles.filter((r) => r.execution !== "manual").length >= 2;

  function updateStep(index: number, patch: Partial<PlanStepDraft>) {
    setSteps((prev) =>
      prev.map((s, idx) => (idx === index ? { ...s, ...patch } : s)),
    );
  }

  function handleChangeDelegationMode(nextMode: "single" | "parallel") {
    setDelegationMode(nextMode);
    setSteps((prev) =>
      applyDelegationMode(prev, nextMode, roles, effectiveLead),
    );
  }

  function togglePredecessor(stepIndex: number, predId: string) {
    const target = steps[stepIndex];
    if (!target) return;
    const nextPreds = target.predecessors.includes(predId)
      ? target.predecessors.filter((id) => id !== predId)
      : [...target.predecessors, predId];
    updateStep(stepIndex, { predecessors: nextPreds });
  }

  function addStep() {
    setSteps((prev) => [
      ...prev,
      {
        id: createRequestId("step"),
        title: `Step ${prev.length + 1}`,
        owner: effectiveLead?.id ?? roles[0]?.id ?? YOU_OWNER,
        criteria: ["Complete step"],
        predecessors: [],
        scope: [],
        outputs: ["artifact"],
      },
    ]);
  }

  function removeStep(index: number) {
    const removed = steps[index];
    if (!removed || steps.length <= 1) return;
    setSteps((prev) =>
      prev
        .filter((_, idx) => idx !== index)
        .map((s) => ({
          ...s,
          predecessors: s.predecessors.filter((id) => id !== removed.id),
        })),
    );
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!validation.valid) return;
    await onApprove({
      plan: initialPlan,
      objective: objective.trim(),
      steps: steps.map((s) => ({
        ...s,
        title: s.title.trim(),
        criteria: s.criteria.map((c) => c.trim()).filter(Boolean),
        outputs: s.outputs.map((o) => o.trim()).filter(Boolean),
      })),
      fingerprint,
      leadRoleId: effectiveLead?.id ?? null,
      delegationMode,
      recommendation,
      dispatch: dispatchNow,
      sendToInteractivePanes: dispatchNow,
    });
  }

  const existingComments = initialPlan?.comments ?? [];

  return (
    <Dialog
      open={open}
      title="Review & edit lead’s plan"
      onClose={onClose}
    >
      <form onSubmit={handleSubmit}>
        <label>
          Objective
          <input
            required
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
          />
        </label>

        {roles.length > 0 && (
          <label>
            Lead agent
            <select
              aria-label="Lead agent"
              value={selectedLeadId}
              onChange={(e) => setSelectedLeadId(e.target.value)}
            >
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} ({r.provider})
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="relay-plan-advisor" data-testid="plan-editor-advisor">
          <div className="relay-flex">
            <strong className="relay-grow">{recommendation.summary}</strong>
            {recommendation.mode !== delegationMode && (
              <button
                type="button"
                className="relay-outline"
                onClick={() => handleChangeDelegationMode(recommendation.mode)}
              >
                Apply {recommendation.mode}
              </button>
            )}
          </div>
          <div className="muted" style={{ marginTop: 4 }}>
            {recommendation.rationale}
          </div>
          <div className="relay-plan-advisor-metrics">
            <span>Active agents: {recommendation.activeAgentCount}</span>
            <span>Parallel steps: {recommendation.parallelStepCount}</span>
            <span>
              Est. tokens: {recommendation.estimatedSingleTokens.toLocaleString()} single
              {" / "}
              {recommendation.estimatedParallelTokens.toLocaleString()} parallel (
              {recommendation.tokenOverheadPercent >= 0 ? "+" : ""}
              {recommendation.tokenOverheadPercent}%)
            </span>
            <span>Est. speedup: {recommendation.estimatedSpeedup}x</span>
          </div>

          <div className="relay-actions" style={{ marginTop: 8 }}>
            <button
              type="button"
              className={
                delegationMode === "single" ? "relay-primary" : "relay-outline"
              }
              onClick={() => handleChangeDelegationMode("single")}
            >
              Single agent (lead)
            </button>
            <button
              type="button"
              className={
                delegationMode === "parallel" ? "relay-primary" : "relay-outline"
              }
              disabled={!multipleAgentsAvailable}
              title={
                multipleAgentsAvailable
                  ? "Delegate independent steps across active agents"
                  : "Add at least 2 agent roles to delegate in parallel"
              }
              onClick={() => handleChangeDelegationMode("parallel")}
            >
              Delegate in parallel
            </button>
          </div>
        </div>

        <p className="muted">
          Edit steps, roles, prerequisites, and allowed outputs before
          starting. Any edit updates the approval fingerprint ({fingerprint}).
        </p>

        {!validation.valid && (
          <div className="relay-notice error" role="alert">
            <Icon name="question" />
            <div>{validation.errors.join(" ")}</div>
          </div>
        )}

        {steps.map((step, idx) => (
          <div key={step.id} className="relay-plan-step">
            <div className="relay-flex">
              <strong className="relay-grow">Step {idx + 1}</strong>
              {steps.length > 1 && (
                <button
                  type="button"
                  className="relay-outline"
                  onClick={() => removeStep(idx)}
                >
                  Remove
                </button>
              )}
            </div>

            <label>
              Step title
              <textarea
                required
                rows={2}
                aria-label={`Step ${idx + 1} title`}
                value={step.title}
                onChange={(e) => updateStep(idx, { title: e.target.value })}
              />
            </label>

            <label>
              Role / owner
              <select
                aria-label={`Step ${idx + 1} owner`}
                value={step.owner}
                onChange={(e) => updateStep(idx, { owner: e.target.value })}
              >
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
                <option value={YOU_OWNER}>You</option>
              </select>
            </label>

            <label>
              Allowed outputs (comma-separated)
              <input
                required
                aria-label={`Step ${idx + 1} outputs`}
                value={step.outputs.join(", ")}
                onChange={(e) =>
                  updateStep(idx, {
                    outputs: e.target.value
                      .split(",")
                      .map((v) => v.trim())
                      .filter(Boolean),
                  })
                }
              />
            </label>

            {steps.length > 1 && (
              <div style={{ marginTop: 10 }}>
                <small style={{ fontWeight: 550 }}>Prerequisites</small>
                <div className="relay-plan-deps">
                  {steps.map((other, otherIdx) =>
                    other.id === step.id ? null : (
                      <label key={other.id}>
                        <input
                          type="checkbox"
                          checked={step.predecessors.includes(other.id)}
                          onChange={() => togglePredecessor(idx, other.id)}
                        />
                        Step {otherIdx + 1}: {other.title || other.id}
                      </label>
                    ),
                  )}
                </div>
              </div>
            )}
          </div>
        ))}

        <div className="relay-actions" style={{ marginTop: 14 }}>
          <button type="button" className="relay-outline" onClick={addStep}>
            <Icon name="plus" />
            Add step
          </button>
        </div>

        {(existingComments.length > 0 || onRetry) && (
          <div className="relay-plan-comments">
            {existingComments.length > 0 && (
              <>
                <small style={{ fontWeight: 550 }}>
                  Plan comments ({existingComments.length})
                </small>
                {existingComments.map((c) => (
                  <div key={c.id} className="relay-plan-comment">
                    <small>
                      <b>
                        {c.author === YOU_OWNER
                          ? "You"
                          : roles.find((r) => r.id === c.author)?.name ?? c.author}
                      </b>{" "}
                      · {c.kind}
                    </small>
                    <div>{c.body}</div>
                  </div>
                ))}
              </>
            )}
            {onRetry && (
              <label>
                Comments / feedback for lead retry
                <textarea
                  rows={2}
                  placeholder="Ask the lead to adjust scope, add tests, or switch delegation strategy…"
                  value={retryFeedback}
                  onChange={(e) => setRetryFeedback(e.target.value)}
                />
              </label>
            )}
          </div>
        )}

        <label className="relay-plan-dispatch-check">
          <input
            type="checkbox"
            checked={dispatchNow}
            onChange={(e) => setDispatchNow(e.target.checked)}
          />
          Dispatch ready steps immediately (start managed runs &amp; send briefs to active interactive panes)
        </label>

        <div className="relay-actions">
          <button
            type="button"
            className="relay-outline"
            disabled={busy}
            onClick={() => void onReject(initialPlan)}
          >
            Reject plan
          </button>
          {onRetry && (
            <button
              type="button"
              className="relay-outline"
              disabled={busy || !objective.trim()}
              onClick={() =>
                void onRetry({
                  plan: initialPlan,
                  objective: objective.trim(),
                  feedback: retryFeedback.trim() || undefined,
                  delegationMode,
                  leadRoleId: effectiveLead?.id,
                })
              }
            >
              Retry with lead
            </button>
          )}
          {onSaveDraft && (
            <button
              type="button"
              className="relay-outline"
              disabled={busy || !validation.valid}
              onClick={() =>
                void onSaveDraft({
                  plan: initialPlan,
                  objective: objective.trim(),
                  steps,
                  leadRoleId: effectiveLead?.id ?? null,
                  delegationMode,
                  recommendation,
                })
              }
            >
              Save draft
            </button>
          )}
          <button
            type="submit"
            className="relay-primary relay-push"
            disabled={busy || !validation.valid}
          >
            Start plan
          </button>
        </div>
      </form>
    </Dialog>
  );
}
