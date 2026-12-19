import type { Snapshot } from "@relay/contracts";
import type { ProviderAvailability } from "./state.ts";

export type ContextTone = "normal" | "warn" | "critical";
export type UsageScope = "project" | "workspace";

export interface ProviderUsageSummary {
  provider: string;
  displayName: string;
  available: boolean;
  isActive: boolean;
  activeAttempts: number;
  activeSessions: number;
  totalAttempts: number;
  models: string[];
  primaryModel: string | null;
  totalTokens: number | null;
  totalCost: number | null;
  usageSharePercent: number;
  contextTokens: number | null;
  contextLimit: number;
  contextPercent: number | null;
  contextTone: ContextTone;
}

export interface UsageOverview {
  providers: ProviderUsageSummary[];
  activeProviderCount: number;
  liveProviderCount: number;
  totalTokens: number | null;
  totalCost: number | null;
  peakContextPercent: number | null;
  peakContextTone: ContextTone;
}

export interface BuildUsageOptions {
  projectId?: string | null;
  includeIdleAvailable?: boolean;
}

export const USAGE_METER_OPEN_STORAGE_KEY = "relay.ui.usageMeterOpen";
export const USAGE_METER_SCOPE_STORAGE_KEY = "relay.ui.usageMeterScope";

const ACTIVE_STATES = new Set([
  "queued",
  "starting",
  "running",
  "waiting",
  "stopping",
]);

const IGNORED_PROVIDERS = new Set(["manual", "you", ""]);

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude",
  "claude-code": "Claude Code",
  codex: "Codex",
  openai: "OpenAI",
  ollama: "Ollama",
  gemini: "Gemini",
  fake: "Fake",
};

export function formatProviderName(provider: string): string {
  const key = provider.trim().toLowerCase();
  if (PROVIDER_DISPLAY_NAMES[key]) return PROVIDER_DISPLAY_NAMES[key];
  return provider
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Resolves the nominal context window size (in tokens) for a provider/model pair.
 * Matches server provider defaults (e.g., Ollama CONTEXT_TOKENS = 16,384).
 */
export function getModelContextLimit(
  provider: string,
  model?: string | null,
): number {
  const p = provider.trim().toLowerCase();
  const m = (model ?? "").trim().toLowerCase();

  if (m.includes("gemini")) return 1_000_000;
  if (p === "gemini") return 1_000_000;

  if (p === "ollama") return 16_384;

  if (p === "claude" || p === "claude-code" || m.includes("claude")) {
    return 200_000;
  }

  if (p === "codex" || p === "openai" || m.includes("codex") || m.includes("gpt-5")) {
    if (m.includes("gpt-4o") || m.includes("gpt-4-turbo")) return 128_000;
    return 200_000;
  }

  if (m.includes("gpt-4")) return 128_000;

  return 128_000;
}

export function getContextTone(percent: number | null): ContextTone {
  if (percent === null) return "normal";
  if (percent >= 90) return "critical";
  if (percent >= 70) return "warn";
  return "normal";
}

export function formatTokenCount(tokens: number | null): string {
  if (tokens === null || !Number.isFinite(tokens)) return "—";
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${val >= 10 ? val.toFixed(0) : val.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (abs >= 1_000) {
    const val = tokens / 1_000;
    return `${val >= 100 ? val.toFixed(0) : val.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${Math.round(tokens)}`;
}

export function formatCostUsd(
  cost: number | null,
  provider?: string,
): string {
  if (cost === null || !Number.isFinite(cost)) return "—";
  if (cost === 0 && provider?.trim().toLowerCase() === "ollama") {
    return "Local ($0)";
  }
  if (cost === 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

interface ProviderBucket {
  provider: string;
  available: boolean;
  activeAttempts: number;
  activeSessions: number;
  totalAttempts: number;
  models: Set<string>;
  activeModel: string | null;
  latestModel: string | null;
  totalTokens: number;
  hasTokens: boolean;
  totalCost: number;
  hasCost: boolean;
  activeContextTokens: number | null;
  latestContextTokens: number | null;
  latestAttemptTime: number;
}

function parseTimeMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Aggregates token usage, cost, and context-window consumption split by active
 * providers from the live Relay snapshot and provider availability list.
 */
export function buildProviderUsageSummaries(
  snap: Snapshot | null,
  providers: ProviderAvailability[],
  options: BuildUsageOptions = {},
): UsageOverview {
  const projectId = options.projectId ?? null;
  const includeIdleAvailable = options.includeIdleAvailable ?? true;

  const availabilityByProvider = new Map<string, ProviderAvailability>(
    providers.map((p) => [p.provider, p]),
  );
  const roleById = new Map((snap?.roles ?? []).map((r) => [r.id, r]));

  const buckets = new Map<string, ProviderBucket>();
  const ensureBucket = (rawProvider: string): ProviderBucket | null => {
    const provider = rawProvider.trim();
    if (!provider || IGNORED_PROVIDERS.has(provider.toLowerCase())) return null;
    let bucket = buckets.get(provider);
    if (!bucket) {
      const avail = availabilityByProvider.get(provider);
      bucket = {
        provider,
        available: avail ? avail.available : provider === "fake",
        activeAttempts: 0,
        activeSessions: 0,
        totalAttempts: 0,
        models: new Set<string>(),
        activeModel: null,
        latestModel: null,
        totalTokens: 0,
        hasTokens: false,
        totalCost: 0,
        hasCost: false,
        activeContextTokens: null,
        latestContextTokens: null,
        latestAttemptTime: -1,
      };
      buckets.set(provider, bucket);
    }
    return bucket;
  };

  if (snap) {
    // 1. Collect attempt usage and active run attempts
    for (const attempt of snap.attempts) {
      if (projectId && attempt.roleVersion.projectId !== projectId) continue;
      const isAttemptActive = ACTIVE_STATES.has(attempt.state);
      const hasUsage =
        attempt.usage.tokens !== null || attempt.usage.cost !== null;
      if (!isAttemptActive && !hasUsage) continue;

      const bucket = ensureBucket(attempt.roleVersion.provider);
      if (!bucket) continue;

      bucket.totalAttempts += 1;
      if (attempt.roleVersion.model) {
        bucket.models.add(attempt.roleVersion.model);
      }

      if (isAttemptActive) {
        bucket.activeAttempts += 1;
        if (attempt.roleVersion.model && !bucket.activeModel) {
          bucket.activeModel = attempt.roleVersion.model;
        }
      }

      if (attempt.usage.tokens !== null) {
        bucket.totalTokens += attempt.usage.tokens;
        bucket.hasTokens = true;
        if (isAttemptActive) {
          bucket.activeContextTokens =
            bucket.activeContextTokens === null
              ? attempt.usage.tokens
              : Math.max(bucket.activeContextTokens, attempt.usage.tokens);
        }
      }

      if (attempt.usage.cost !== null) {
        bucket.totalCost += attempt.usage.cost;
        bucket.hasCost = true;
      }

      const attemptTime = parseTimeMs(
        attempt.heartbeat ?? attempt.endedAt ?? attempt.startedAt,
      );
      if (attemptTime >= bucket.latestAttemptTime) {
        bucket.latestAttemptTime = attemptTime;
        if (attempt.roleVersion.model) {
          bucket.latestModel = attempt.roleVersion.model;
        }
        if (attempt.usage.tokens !== null) {
          bucket.latestContextTokens = attempt.usage.tokens;
        }
      }
    }

    // 2. Collect active interactive terminal sessions
    for (const session of snap.sessions) {
      if (projectId && session.projectId !== projectId) continue;
      if (!ACTIVE_STATES.has(session.state)) continue;
      const role = roleById.get(session.roleId);
      if (!role) continue;
      const bucket = ensureBucket(role.provider);
      if (!bucket) continue;
      bucket.activeSessions += 1;
      if (role.model) {
        bucket.models.add(role.model);
        if (!bucket.activeModel) bucket.activeModel = role.model;
      }
    }
  }

  // 3. Include available providers that are ready/configured in the current scope
  if (includeIdleAvailable) {
    if (projectId && snap) {
      for (const role of snap.roles) {
        if (role.projectId !== projectId) continue;
        const avail = availabilityByProvider.get(role.provider);
        if (!avail?.available) continue;
        const bucket = ensureBucket(role.provider);
        if (bucket && role.model) {
          bucket.models.add(role.model);
        }
      }
    } else {
      for (const avail of providers) {
        if (!avail.available) continue;
        const bucket = ensureBucket(avail.provider);
        if (bucket && snap) {
          for (const role of snap.roles) {
            if (role.provider === avail.provider && role.model) {
              bucket.models.add(role.model);
            }
          }
        }
      }
    }
  }

  let grandTotalTokens = 0;
  let anyTokens = false;
  let grandTotalCost = 0;
  let anyCost = false;

  for (const b of buckets.values()) {
    if (b.hasTokens) {
      grandTotalTokens += b.totalTokens;
      anyTokens = true;
    }
    if (b.hasCost) {
      grandTotalCost += b.totalCost;
      anyCost = true;
    }
  }

  const summaries: ProviderUsageSummary[] = [...buckets.values()].map((b) => {
    const isActive = b.activeAttempts > 0 || b.activeSessions > 0;
    const models = [...b.models];
    const primaryModel = b.activeModel ?? b.latestModel ?? models[0] ?? null;
    const contextLimit = getModelContextLimit(b.provider, primaryModel);
    const contextTokens = b.activeContextTokens ?? b.latestContextTokens;
    const contextPercent =
      contextTokens !== null
        ? Math.min(100, Math.round((contextTokens / contextLimit) * 100))
        : null;
    const totalTokens = b.hasTokens ? b.totalTokens : null;
    const totalCost = b.hasCost ? b.totalCost : null;
    const usageSharePercent =
      totalTokens !== null && grandTotalTokens > 0
        ? Math.min(100, Math.round((totalTokens / grandTotalTokens) * 100))
        : 0;

    return {
      provider: b.provider,
      displayName: formatProviderName(b.provider),
      available: b.available,
      isActive,
      activeAttempts: b.activeAttempts,
      activeSessions: b.activeSessions,
      totalAttempts: b.totalAttempts,
      models,
      primaryModel,
      totalTokens,
      totalCost,
      usageSharePercent,
      contextTokens,
      contextLimit,
      contextPercent,
      contextTone: getContextTone(contextPercent),
    };
  });

  summaries.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    const aLive = a.activeAttempts + a.activeSessions;
    const bLive = b.activeAttempts + b.activeSessions;
    if (bLive !== aLive) return bLive - aLive;
    const aTok = a.totalTokens ?? -1;
    const bTok = b.totalTokens ?? -1;
    if (bTok !== aTok) return bTok - aTok;
    if (a.available !== b.available) return a.available ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  let peakContextPercent: number | null = null;
  for (const s of summaries) {
    if (s.contextPercent !== null) {
      peakContextPercent =
        peakContextPercent === null
          ? s.contextPercent
          : Math.max(peakContextPercent, s.contextPercent);
    }
  }

  return {
    providers: summaries,
    activeProviderCount: summaries.length,
    liveProviderCount: summaries.filter((s) => s.isActive).length,
    totalTokens: anyTokens ? grandTotalTokens : null,
    totalCost: anyCost ? grandTotalCost : null,
    peakContextPercent,
    peakContextTone: getContextTone(peakContextPercent),
  };
}

export function loadStoredBoolean(key: string, fallback: boolean): boolean {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return fallback;
  } catch {
    return fallback;
  }
}

export function saveStoredBoolean(key: string, value: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value ? "true" : "false");
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export function loadStoredUsageScope(): UsageScope {
  if (typeof window === "undefined") return "workspace";
  try {
    const raw = window.localStorage.getItem(USAGE_METER_SCOPE_STORAGE_KEY);
    return raw === "project" ? "project" : "workspace";
  } catch {
    return "workspace";
  }
}

export function saveStoredUsageScope(scope: UsageScope): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(USAGE_METER_SCOPE_STORAGE_KEY, scope);
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}
