import { accessSync, constants, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fail } from "../store/errors.ts";

export interface LaunchProfile {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly description: string;
  /**
   * When true, the tmux pane inherits the operator's real HOME, PATH, and
   * CLI configuration environment so interactive CLIs can locate their login
   * state and config. Harmless fixture profiles keep an isolated HOME.
   */
  readonly inheritOperatorEnv?: boolean;
  /**
   * When true, the role's model is validated and appended to `args` (e.g.
   * `ollama run <model>`).
   */
  readonly requiresModel?: boolean;
}

/**
 * Harmless, deterministic Node test process used as the default interactive
 * session profile until provider CLI profiles are enabled.
 */
const HARMLESS_FIXTURE_SCRIPT = `
const { createInterface } = require("node:readline");
const input = createInterface({ input: process.stdin, terminal: false });
let count = 0;
process.on("SIGINT", () => console.log("fixture interrupt pid=" + process.pid));
process.stdout.on("resize", () => {
  console.log("fixture size " + process.stdout.columns + "x" + process.stdout.rows);
});
input.on("line", (line) => {
  if (line.startsWith("echo ")) {
    count += 1;
    console.log("fixture echo " + count + " " + line.slice(5));
  } else if (line === "status") {
    console.log("fixture status pid=" + process.pid + " echoes=" + count + " cwd=" + process.cwd());
  } else if (line === "exit") {
    process.exit(0);
  } else if (line.startsWith("exit ")) {
    const code = Number(line.slice(5));
    process.exit(Number.isInteger(code) ? code : 1);
  }
});
console.log("fixture ready pid=" + process.pid + " cwd=" + process.cwd());
`.trim();

export const DEFAULT_LAUNCH_PROFILES: ReadonlyMap<string, LaunchProfile> =
  new Map([
    [
      "fixture",
      {
        id: "fixture",
        label: "Harmless test fixture",
        command: process.execPath,
        args: ["-e", HARMLESS_FIXTURE_SCRIPT],
        description: "Deterministic interactive Node test process",
        inheritOperatorEnv: false,
      },
    ],
    [
      "codex",
      {
        id: "codex",
        label: "Codex CLI",
        command: "codex",
        args: [],
        description: "Interactive Codex CLI session",
        inheritOperatorEnv: true,
      },
    ],
    [
      "claude",
      {
        id: "claude",
        label: "Claude Code CLI",
        command: "claude",
        args: [],
        description: "Interactive Claude Code CLI session",
        inheritOperatorEnv: true,
      },
    ],
    [
      "agy",
      {
        id: "agy",
        label: "Antigravity CLI",
        command: "agy",
        args: [],
        description: "Interactive Antigravity (agy) CLI session",
        inheritOperatorEnv: true,
      },
    ],
    [
      "ollama",
      {
        id: "ollama",
        label: "Ollama CLI",
        command: "ollama",
        args: ["run"],
        description: "Interactive Ollama CLI session (ollama run <model>)",
        inheritOperatorEnv: true,
        requiresModel: true,
      },
    ],
  ]);

const PLACEHOLDER_MODELS = new Set(["default", "interactive", "local", "auto"]);

const OPERATOR_ENV_PASSTHROUGH = [
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "OLLAMA_HOST",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "AGY_HOME",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
] as const;

export function buildSearchPath(basePath = process.env.PATH ?? "/usr/bin:/bin"): string {
  const dirs = basePath.split(delimiter).filter(Boolean);
  const extras = [
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  return [...new Set([...dirs, ...extras])].join(delimiter);
}

/**
 * Builds the environment for an interactive CLI running inside Relay's private
 * tmux server. Preserves the operator's HOME and CLI config/auth locations
 * while keeping tmux itself isolated via `-f /dev/null -S <socket>`.
 */
export function buildInteractiveCliEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: process.env.HOME || homedir(),
    TMPDIR: process.env.TMPDIR || tmpdir(),
    PATH: buildSearchPath(),
    LANG: process.env.LANG || "en_US.UTF-8",
    TERM: "xterm-256color",
  };
  for (const key of OPERATOR_ENV_PASSTHROUGH) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Resolves an executable path without invoking a shell. Returns null if the
 * binary is missing or not executable.
 */
export function resolveExecutable(command: string): string | null {
  if (isAbsolute(command)) {
    try {
      const stat = statSync(command);
      if (!stat.isFile()) return null;
      accessSync(command, constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  for (const dir of buildSearchPath().split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    try {
      const stat = statSync(candidate);
      if (!stat.isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export function inferProfileIdForProvider(provider: string | undefined): string {
  const normalized = (provider ?? "").trim().toLowerCase();
  if (normalized === "codex") return "codex";
  if (normalized === "claude" || normalized === "claude-code") return "claude";
  if (normalized === "agy" || normalized === "antigravity") return "agy";
  if (normalized === "ollama") return "ollama";
  return "fixture";
}

/**
 * Resolves a fixed launch profile by ID and verifies its executable exists.
 * Never falls back to an interactive shell when a profile or binary is missing.
 */
export function resolveProfile(
  profiles: ReadonlyMap<string, LaunchProfile>,
  profileId: string,
): LaunchProfile {
  const profile = profiles.get(profileId);
  if (!profile) {
    fail("invalid_input", `Unknown launch profile: ${profileId}`);
  }
  const resolved = resolveExecutable(profile.command);
  if (!resolved) {
    fail(
      "provider_unavailable",
      `Launch profile '${profileId}' executable '${profile.command}' is not installed or not executable on PATH`,
    );
  }
  return { ...profile, command: resolved };
}

/**
 * Normalizes an operator-configured Ollama host for interactive `ollama run`
 * sessions (supports remote hosts such as `http://192.0.2.10:11434` as well
 * as bare `host:port`). Does not affect the localhost-only summary provider.
 */
export function normalizeOllamaHost(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "http://127.0.0.1:11434";
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    fail(
      "invalid_input",
      `Invalid OLLAMA_HOST value '${trimmed}'. Expected an http(s) URL such as http://127.0.0.1:11434.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(
      "invalid_input",
      `Unsupported OLLAMA_HOST protocol '${parsed.protocol}'. Use http:// or https://.`,
    );
  }
  if (!parsed.hostname) {
    fail("invalid_input", `Invalid OLLAMA_HOST value '${trimmed}'.`);
  }
  return parsed.origin;
}

export function validateOllamaModelName(model: string): string {
  const trimmed = model.trim();
  if (
    !trimmed ||
    PLACEHOLDER_MODELS.has(trimmed.toLowerCase()) ||
    trimmed.startsWith("-") ||
    /\s/.test(trimmed)
  ) {
    fail(
      "invalid_input",
      "Ollama interactive role requires an installed model name (for example, qwen2.5-coder:7b).",
    );
  }
  return trimmed;
}

export async function checkInteractiveOllamaModel(options: {
  host: string;
  model: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ host: string; model: string; availableModels: string[] }> {
  const host = normalizeOllamaHost(options.host);
  const model = validateOllamaModelName(options.model);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 3_000;

  let response: Response;
  try {
    response = await fetchFn(`${host}/api/tags`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const detail =
      error instanceof Error && error.message ? ` (${error.message})` : "";
    fail(
      "provider_unavailable",
      `Ollama server at ${host} is unreachable${detail}. Check OLLAMA_HOST or verify the Ollama server is running.`,
    );
  }

  if (!response.ok) {
    fail(
      "provider_unavailable",
      `Ollama server at ${host} returned HTTP ${response.status}. Check OLLAMA_HOST or verify the Ollama server is healthy.`,
    );
  }

  let body: { models?: Array<{ name?: string; model?: string }> };
  try {
    body = (await response.json()) as {
      models?: Array<{ name?: string; model?: string }>;
    };
  } catch {
    fail(
      "provider_unavailable",
      `Ollama server at ${host} returned an invalid response from /api/tags.`,
    );
  }

  const availableModels = (body.models ?? [])
    .map((m) => (m.name ?? m.model ?? "").trim())
    .filter(Boolean);

  const normalizedTarget = model.includes(":") ? model : `${model}:latest`;
  const matched = availableModels.some(
    (installed) => installed === model || installed === normalizedTarget,
  );

  if (!matched) {
    const summary =
      availableModels.length > 0
        ? `Available models: ${availableModels.slice(0, 8).join(", ")}.`
        : "No models are installed on that server.";
    fail(
      "provider_unavailable",
      `Ollama model '${model}' was not found on ${host}. ${summary}`,
    );
  }

  return { host, model, availableModels };
}
