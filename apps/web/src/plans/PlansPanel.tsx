import { useState, type FormEvent } from "react";
import "./plans.css";
import type { Plan, Role } from "../workspace/state.ts";

export function PlansPanel({
  plans,
  roles,
  busy,
  onEditPlan,
  onApprovePlan,
  onRejectPlan,
  onAddComment,
  onRetryPlan,
  onTogglePausePlan,
  onReturnToLead,
}: {
  plans: Plan[];
  roles: Role[];
  busy: boolean;
  onEditPlan: (plan: Plan) => void;
  onApprovePlan: (plan: Plan) => Promise<void> | void;
  onRejectPlan: (plan: Plan) => Promise<void> | void;
  onAddComment?: (plan: Plan, body: string) => Promise<void> | void;
  onRetryPlan?: (
    plan: Plan,
    options?: { feedback?: string; delegationMode?: "auto" | "single" | "parallel" },
  ) => Promise<void> | void;
  onTogglePausePlan?: (plan: Plan) => Promise<void> | void;
  onReturnToLead?: (plan: Plan) => Promise<void> | void;
}) {
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});

  const visiblePlans = plans.filter((p) => p.status !== "cancelled");
  if (visiblePlans.length === 0) return null;

  const ownerName = (ownerId: string) =>
    ownerId === "you"
      ? "You"
      : roles.find((r) => r.id === ownerId)?.name ?? ownerId;

  async function submitComment(e: FormEvent, plan: Plan) {
    e.preventDefault();
    const text = (commentDrafts[plan.id] ?? "").trim();
    if (!text || !onAddComment) return;
    await onAddComment(plan, text);
    setCommentDrafts((prev) => ({ ...prev, [plan.id]: "" }));
  }

  return (
    <section className="relay-section" data-testid="plans-panel">
      <h3>
        Plans <span className="relay-counter">{visiblePlans.length}</span>
      </h3>
      {visiblePlans.map((p) => {
        const comments = p.comments ?? [];
        const rec = p.recommendation ?? null;
        const draft = commentDrafts[p.id] ?? "";
        const sourceLabel =
          p.generationSource === "provider"
            ? "Lead provider"
            : p.generationSource === "fallback"
              ? "Lead advisor"
              : p.generationSource === "api"
                ? "Agent API"
                : null;

        return (
          <div key={p.id} className="relay-plan-card">
            <div className="relay-flex">
              <strong className="relay-grow">{p.objective}</strong>
              <small>
                {p.status}
                {p.approvalFingerprint ? ` · ${p.approvalFingerprint}` : ""}
              </small>
            </div>

            {(p.leadRoleId || p.delegationMode || sourceLabel) && (
              <div className="relay-plan-meta">
                {p.leadRoleId && (
                  <span className="relay-plan-pill">
                    Lead: {ownerName(p.leadRoleId)}
                  </span>
                )}
                {p.delegationMode && (
                  <span
                    className={`relay-plan-pill ${p.delegationMode === "parallel" ? "parallel" : ""}`}
                  >
                    {p.delegationMode === "parallel"
                      ? "Parallel delegation"
                      : "Single agent"}
                  </span>
                )}
                {sourceLabel && (
                  <span className="relay-plan-pill">{sourceLabel}</span>
                )}
              </div>
            )}

            {rec && (
              <div className="relay-plan-advisor" data-testid="plan-advisor">
                <strong>{rec.summary}</strong>
                <div className="muted" style={{ marginTop: 3 }}>
                  {rec.rationale}
                </div>
                <div className="relay-plan-advisor-metrics">
                  <span>Active agents: {rec.activeAgentCount}</span>
                  <span>Parallel steps: {rec.parallelStepCount}</span>
                  <span>
                    Est. tokens: {rec.estimatedSingleTokens.toLocaleString()} single
                    {" / "}
                    {rec.estimatedParallelTokens.toLocaleString()} parallel (
                    {rec.tokenOverheadPercent >= 0 ? "+" : ""}
                    {rec.tokenOverheadPercent}%)
                  </span>
                  <span>Est. speedup: {rec.estimatedSpeedup}x</span>
                </div>
              </div>
            )}

            <div className="relay-list">
              {p.steps.map((s, idx) => (
                <div key={s.id} className="relay-entry" style={{ padding: "8px 0" }}>
                  <small>
                    Step {idx + 1} · {ownerName(s.owner)} · Outputs:{" "}
                    {s.outputs.join(", ")}
                    {s.predecessors.length > 0
                      ? ` · After ${s.predecessors.length} prerequisite(s)`
                      : ""}
                  </small>
                  {s.title}
                </div>
              ))}
            </div>

            {(comments.length > 0 || (p.status === "proposed" && onAddComment)) && (
              <div className="relay-plan-comments">
                <small style={{ fontWeight: 550 }}>
                  Comments &amp; revisions ({comments.length})
                </small>
                {comments.map((c) => (
                  <div key={c.id} className="relay-plan-comment">
                    <small>
                      <b>{c.author === "you" ? "You" : ownerName(c.author)}</b>
                      {" · "}
                      {c.kind}
                    </small>
                    <div>{c.body}</div>
                  </div>
                ))}
                {p.status === "proposed" && onAddComment && (
                  <form
                    className="relay-plan-comment-form"
                    onSubmit={(e) => void submitComment(e, p)}
                  >
                    <input
                      aria-label={`Comment on ${p.objective}`}
                      placeholder="Leave a comment or revision note for the lead…"
                      value={draft}
                      onChange={(e) =>
                        setCommentDrafts((prev) => ({
                          ...prev,
                          [p.id]: e.target.value,
                        }))
                      }
                    />
                    <button
                      type="submit"
                      className="relay-outline"
                      disabled={busy || !draft.trim()}
                    >
                      Comment
                    </button>
                  </form>
                )}
              </div>
            )}

            <div className="relay-actions" style={{ marginTop: 10 }}>
              {p.status === "proposed" && (
                <>
                  <button
                    type="button"
                    className="relay-outline"
                    disabled={busy}
                    onClick={() => onEditPlan(p)}
                  >
                    Edit plan
                  </button>
                  {onRetryPlan && (
                    <button
                      type="button"
                      className="relay-outline"
                      disabled={busy}
                      onClick={() => {
                        const feedback = draft.trim() || undefined;
                        if (feedback) {
                          setCommentDrafts((prev) => ({ ...prev, [p.id]: "" }));
                        }
                        void onRetryPlan(p, { feedback });
                      }}
                    >
                      Retry with lead
                    </button>
                  )}
                  <button
                    type="button"
                    className="relay-outline"
                    disabled={busy}
                    onClick={() => void onRejectPlan(p)}
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    className="relay-primary"
                    disabled={busy}
                    onClick={() => void onApprovePlan(p)}
                  >
                    Approve &amp; start
                  </button>
                </>
              )}
              {(p.status === "approved" ||
                p.status === "running" ||
                p.status === "paused") && (
                <>
                  {onTogglePausePlan && (
                    <button
                      type="button"
                      className="relay-outline"
                      disabled={busy}
                      onClick={() => void onTogglePausePlan(p)}
                    >
                      {p.status === "paused"
                        ? "Resume scheduling"
                        : "Pause scheduling"}
                    </button>
                  )}
                  {onReturnToLead && (
                    <button
                      type="button"
                      className="relay-outline"
                      disabled={busy}
                      onClick={() => void onReturnToLead(p)}
                    >
                      Return to lead
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
