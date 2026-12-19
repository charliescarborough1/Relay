import { Icon } from "../ui/icons.tsx";
import {
  formatCostUsd,
  formatTokenCount,
  type ProviderUsageSummary,
  type UsageOverview,
  type UsageScope,
} from "./usage.ts";

export interface UsageMeterToggleProps {
  open: boolean;
  overview: UsageOverview;
  onToggle: () => void;
}

export function UsageMeterToggle({
  open,
  overview,
  onToggle,
}: UsageMeterToggleProps) {
  const hasTokens = overview.totalTokens !== null;
  const statText = hasTokens
    ? `${formatTokenCount(overview.totalTokens)} tok`
    : overview.liveProviderCount > 0
      ? `${overview.liveProviderCount} live`
      : overview.activeProviderCount > 0
        ? `${overview.activeProviderCount} ready`
        : null;

  return (
    <button
      type="button"
      className={open ? "relay-usage-toggle on" : "relay-usage-toggle"}
      aria-expanded={open}
      aria-controls="relay-usage-panel"
      aria-label={
        open ? "Hide usage and context meter" : "Show usage and context meter"
      }
      title="Toggle usage meter & context counter (Alt+U)"
      data-testid="usage-meter-toggle"
      onClick={onToggle}
    >
      <Icon name="gauge" />
      <span>Usage</span>
      {statText && <span className="relay-usage-toggle-stat">{statText}</span>}
      {overview.peakContextPercent !== null && (
        <span
          className={`relay-usage-toggle-ctx ${overview.peakContextTone}`}
          title="Peak context window usage across active providers"
        >
          {overview.peakContextPercent}% ctx
        </span>
      )}
    </button>
  );
}

function formatProviderActivityLabel(p: ProviderUsageSummary): string {
  const parts: string[] = [];
  if (p.activeAttempts > 0) {
    parts.push(`${p.activeAttempts} run${p.activeAttempts === 1 ? "" : "s"}`);
  }
  if (p.activeSessions > 0) {
    parts.push(
      `${p.activeSessions} session${p.activeSessions === 1 ? "" : "s"}`,
    );
  }
  if (parts.length > 0) return parts.join(" · ");
  if (p.totalAttempts > 0) {
    return `${p.totalAttempts} run${p.totalAttempts === 1 ? "" : "s"}`;
  }
  return p.available ? "Ready" : "Idle";
}

export interface UsageMeterPanelProps {
  open: boolean;
  overview: UsageOverview;
  scope: UsageScope;
  canScopeToProject: boolean;
  projectName?: string | null;
  onScopeChange: (scope: UsageScope) => void;
  onClose: () => void;
}

export function UsageMeterPanel({
  open,
  overview,
  scope,
  canScopeToProject,
  projectName,
  onScopeChange,
  onClose,
}: UsageMeterPanelProps) {
  if (!open) return null;

  return (
    <section
      id="relay-usage-panel"
      className="relay-usage-panel"
      aria-label="Usage meter and context usage by active provider"
      data-testid="usage-meter-panel"
    >
      <div className="relay-usage-head">
        <div className="relay-usage-totals">
          <span className="relay-usage-title">
            <Icon name="gauge" />
            <span>Usage &amp; context</span>
          </span>
          <span className="relay-usage-chip" data-testid="usage-total-tokens">
            {overview.totalTokens !== null
              ? `${formatTokenCount(overview.totalTokens)} tokens`
              : "0 tokens"}
          </span>
          {overview.totalCost !== null && (
            <span className="relay-usage-chip" data-testid="usage-total-cost">
              {formatCostUsd(overview.totalCost)}
            </span>
          )}
          <span>
            {overview.activeProviderCount}{" "}
            {overview.activeProviderCount === 1
              ? "active provider"
              : "active providers"}
            {overview.liveProviderCount > 0
              ? ` (${overview.liveProviderCount} live)`
              : ""}
          </span>
        </div>

        <div className="relay-usage-head-actions">
          {canScopeToProject && (
            <div
              className="relay-usage-scope"
              role="group"
              aria-label="Usage scope"
            >
              <button
                type="button"
                className={scope === "project" ? "on" : ""}
                aria-pressed={scope === "project"}
                onClick={() => onScopeChange("project")}
              >
                {projectName ? "Project" : "Current"}
              </button>
              <button
                type="button"
                className={scope === "workspace" ? "on" : ""}
                aria-pressed={scope === "workspace"}
                onClick={() => onScopeChange("workspace")}
              >
                All projects
              </button>
            </div>
          )}

          <button
            type="button"
            className="relay-icon"
            aria-label="Hide usage meter"
            title="Hide usage meter (Alt+U)"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
      </div>

      {overview.providers.length === 0 ? (
        <p className="relay-usage-empty">
          No active providers detected
          {scope === "project" && projectName ? ` in ${projectName}` : ""}.
          Usage meters and context counters appear automatically when providers
          are available or running tasks.
        </p>
      ) : (
        <div className="relay-usage-grid">
          {overview.providers.map((p) => {
            const activityLabel = formatProviderActivityLabel(p);
            const usageBarWidth =
              p.totalTokens !== null && p.totalTokens > 0
                ? Math.max(4, p.usageSharePercent)
                : 0;
            const contextBarWidth =
              p.contextPercent !== null && p.contextTokens && p.contextTokens > 0
                ? Math.max(3, p.contextPercent)
                : 0;

            return (
              <article
                key={p.provider}
                className={
                  p.isActive ? "relay-usage-card live" : "relay-usage-card"
                }
                data-testid={`usage-provider-${p.provider}`}
              >
                <div className="relay-usage-card-top">
                  <div className="relay-usage-provider">
                    <i
                      className={p.isActive ? "relay-dot live" : "relay-dot"}
                      aria-hidden="true"
                    />
                    <strong title={p.provider}>{p.displayName}</strong>
                    {p.primaryModel && (
                      <span
                        className="relay-usage-model"
                        title={p.models.join(", ")}
                      >
                        {p.primaryModel}
                      </span>
                    )}
                  </div>
                  <span
                    className={
                      p.isActive
                        ? "relay-usage-status live"
                        : "relay-usage-status"
                    }
                  >
                    {activityLabel}
                  </span>
                </div>

                <div className="relay-meter-group">
                  <div className="relay-meter-row">
                    <span className="relay-meter-label">Usage</span>
                    <span className="relay-meter-value">
                      {p.totalTokens !== null
                        ? `${formatTokenCount(p.totalTokens)} tok`
                        : "No tokens yet"}
                      {p.totalCost !== null && (
                        <span className="muted">
                          {" "}
                          · {formatCostUsd(p.totalCost, p.provider)}
                        </span>
                      )}
                      {p.totalTokens !== null && overview.providers.length > 1 && (
                        <span className="relay-meter-pct">
                          {p.usageSharePercent}%
                        </span>
                      )}
                    </span>
                  </div>
                  <div
                    className="relay-meter-track"
                    role="progressbar"
                    aria-label={`${p.displayName} token usage share`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={p.usageSharePercent}
                  >
                    <div
                      className="relay-meter-fill usage"
                      style={{ width: `${usageBarWidth}%` }}
                    />
                  </div>
                </div>

                <div className="relay-meter-group">
                  <div className="relay-meter-row">
                    <span className="relay-meter-label">Context</span>
                    <span className="relay-meter-value">
                      {p.contextTokens !== null ? (
                        <>
                          {formatTokenCount(p.contextTokens)}{" "}
                          <span className="muted">
                            / {formatTokenCount(p.contextLimit)}
                          </span>
                          <span className={`relay-meter-pct ${p.contextTone}`}>
                            {p.contextPercent}%
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="muted">
                            {p.activeSessions > 0 ? "Interactive · " : "— / "}
                            {formatTokenCount(p.contextLimit)}
                          </span>
                        </>
                      )}
                    </span>
                  </div>
                  <div
                    className="relay-meter-track"
                    role="progressbar"
                    aria-label={`${p.displayName} context window usage`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={p.contextPercent ?? 0}
                  >
                    <div
                      className={`relay-meter-fill context ${p.contextTone}`}
                      style={{ width: `${contextBarWidth}%` }}
                    />
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
