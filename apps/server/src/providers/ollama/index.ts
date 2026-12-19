import type { Adapter, Event } from "@relay/contracts";
import * as contracts from "@relay/contracts";
import type { z } from "zod";
import { fail, StoreError } from "../../store/errors.ts";

type Attempt = z.infer<typeof contracts.attempt>;
type Usage = z.infer<typeof contracts.usage>;

export interface OllamaProviderOptions {
  /** Loopback HTTP origin. Anything else is rejected. */
  baseUrl?: string;
  /** Model that `health()` requires. Without it, any local model will do. */
  model?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  healthTimeoutMs?: number;
  /** Task text for a managed attempt. An attempt carries only IDs and role text. */
  resolvePrompt?: (context: Attempt) => string;
  now?: () => number;
}

export interface GenerateRequest {
  model: string;
  system: string;
  prompt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onDelta?: (text: string) => void;
}

export interface GenerateResult {
  text: string;
  /** The installed model name that ran, tag included. */
  model: string;
  tokens: number | null;
}

export interface OllamaProvider extends Adapter {
  generate(request: GenerateRequest): Promise<GenerateResult>;
}

const CAPABILITIES = {
  approval: false,
  interrupt: true,
  resume: false,
  steer: false,
  usage: true,
  interactive: false,
} as const;

export const MAX_INPUT_CHARS = 32_000;
const MAX_OUTPUT_CHARS = 100_000;
const CONTEXT_TOKENS = 16_384;

function loopbackOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail("invalid_input", "Ollama URL is not a valid URL");
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    fail("denied_scope", "Ollama must be a plain HTTP loopback origin");
  // Never depend on how this machine resolves "localhost".
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.origin;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Ollama proxies cloud models through the local server; those leave the Mac. */
const isCloudName = (name: string) => /[:-]cloud$/i.test(name);

const withTag = (name: string) =>
  name.slice(name.lastIndexOf("/") + 1).includes(":") ? name : `${name}:latest`;

export function createOllamaProvider(
  options: OllamaProviderOptions = {},
): OllamaProvider {
  const origin = loopbackOrigin(options.baseUrl ?? "http://127.0.0.1:11434");
  const send = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const healthTimeoutMs = options.healthTimeoutMs ?? 3000;
  const now = options.now ?? Date.now;
  let seq = 0;
  // At most one local generation at a time.
  let gate: Promise<void> = Promise.resolve();

  const runtimes = new Map<
    string,
    {
      controller: AbortController;
      result: Promise<GenerateResult>;
      tokens: number | null;
    }
  >();

  const request = async (
    path: string,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<Response> => {
    const response = await send(origin + path, {
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal,
    });
    if (!response.ok)
      fail("provider_unavailable", `Ollama returned HTTP ${response.status}`);
    return response;
  };

  const localModels = async (signal: AbortSignal): Promise<string[]> => {
    const body = record(await (await request("/api/tags", signal)).json());
    if (!Array.isArray(body.models))
      fail("provider_unavailable", "Unexpected response from Ollama");
    return body.models.map(record).flatMap((item) => {
      const name = item.name;
      return typeof name === "string" &&
        !isCloudName(name) &&
        !item.remote_host &&
        !item.remote_model
        ? [name]
        : [];
    });
  };

  const installed = (models: string[], wanted: string) =>
    models.find((name) => withTag(name) === withTag(wanted)) ??
    fail("provider_unavailable", `Local model '${wanted}' is not installed`);

  /** Maps any transport failure to a contract code without leaking details. */
  const explain = (error: unknown, deadline: AbortSignal): StoreError => {
    if (deadline.aborted)
      return new StoreError("provider_unavailable", "Ollama timed out");
    if (error instanceof StoreError) return error;
    return new StoreError("provider_unavailable", "Cannot reach local Ollama");
  };

  async function chat(
    input: GenerateRequest,
    signal: AbortSignal,
  ): Promise<GenerateResult> {
    const model = installed(await localModels(signal), input.model);
    const response = await request("/api/chat", signal, {
      model,
      stream: true,
      // No `tools` key: the model is offered nothing to call.
      messages: [
        { role: "system", content: input.system },
        { role: "user", content: input.prompt },
      ],
      options: { num_ctx: CONTEXT_TOKENS },
    });
    if (!response.body)
      fail("provider_unavailable", "Ollama sent an empty response");

    let text = "";
    let buffer = "";
    let tokens: number | null = null;
    let done = false;

    const read = (line: string) => {
      if (!line.trim()) return;
      let chunk: Record<string, unknown>;
      try {
        chunk = record(JSON.parse(line));
      } catch {
        fail("provider_unavailable", "Unreadable response from Ollama");
      }
      if (chunk.error)
        fail("provider_unavailable", "Ollama reported a generation error");
      const message = record(chunk.message);
      const calls = message.tool_calls;
      if (calls && !(Array.isArray(calls) && calls.length === 0))
        fail("unsupported", "Local models cannot use tools, files or a shell");
      if (typeof message.content === "string" && message.content) {
        text += message.content;
        if (text.length > MAX_OUTPUT_CHARS)
          fail("provider_unavailable", "Ollama reply is too long");
        input.onDelta?.(message.content);
      }
      if (chunk.done === true) {
        done = true;
        const counts = [chunk.prompt_eval_count, chunk.eval_count].filter(
          (n): n is number => Number.isSafeInteger(n) && (n as number) >= 0,
        );
        tokens = counts.length ? counts.reduce((a, b) => a + b) : null;
      }
    };

    const decoder = new TextDecoder();
    for await (const bytes of response.body) {
      signal.throwIfAborted();
      buffer += decoder.decode(bytes, { stream: true });
      if (buffer.length > MAX_OUTPUT_CHARS)
        fail("provider_unavailable", "Ollama reply is too long");
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      lines.forEach(read);
    }
    read(buffer + decoder.decode());
    signal.throwIfAborted();
    if (!done) fail("provider_unavailable", "Ollama reply was cut off");
    if (!text.trim()) fail("provider_unavailable", "Ollama reply was empty");
    return { text: text.trim(), model, tokens };
  }

  async function generate(input: GenerateRequest): Promise<GenerateResult> {
    if (!input.model.trim()) fail("invalid_input", "No model selected");
    if (isCloudName(input.model))
      fail("denied_scope", "Cloud models are not local");
    if (input.system.length + input.prompt.length > MAX_INPUT_CHARS)
      fail("invalid_input", "Selected text is too long for the local model");

    // The deadline covers queueing, so a caller never waits without limit.
    const deadline = AbortSignal.timeout(
      Math.min(timeoutMs, input.timeoutMs ?? timeoutMs),
    );
    const signal = input.signal
      ? AbortSignal.any([input.signal, deadline])
      : deadline;

    const previous = gate;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    gate = previous.then(() => mine);
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      signal.throwIfAborted();
      await Promise.race([previous, aborted]);
      return await Promise.race([chat(input, signal), aborted]);
    } catch (error) {
      if (input.signal?.aborted)
        fail("provider_unavailable", "Generation cancelled");
      throw explain(error, deadline);
    } finally {
      signal.removeEventListener("abort", onAbort);
      release();
    }
  }

  const makeEvent = (context: Attempt, summary: string): Event =>
    contracts.event.parse({
      v: 1,
      seq: ++seq,
      type: "attempt.changed",
      projectId: context.roleVersion.projectId,
      taskId: context.taskId,
      attemptId: context.id,
      at: new Date(now()).toISOString(),
      data: { summary },
    });

  const runtimeFor = (context: Attempt) =>
    runtimes.get(context.id) ??
    fail("not_found", `No active Ollama attempt ${context.id}`);

  const unsupported = (what: string): never =>
    fail("unsupported", `Ollama does not support ${what}`);

  return {
    generate,

    async health() {
      const deadline = AbortSignal.timeout(healthTimeoutMs);
      const base = { provider: "ollama", capabilities: CAPABILITIES };
      try {
        const models = await localModels(deadline);
        if (options.model) installed(models, options.model);
        else if (!models.length)
          fail("provider_unavailable", "No local model is installed");
        return { ...base, available: true };
      } catch (error) {
        return {
          ...base,
          available: false,
          reason: explain(error, deadline).message,
        };
      }
    },

    async start(context) {
      const wanted = context.roleVersion.capabilities;
      if (
        context.roleVersion.policy.length ||
        wanted.approval ||
        wanted.resume ||
        wanted.steer ||
        wanted.interactive ||
        context.execution === "interactive" ||
        context.execution === "manual"
      )
        fail("unsupported", "Ollama roles are text only, without tools");
      if (runtimes.has(context.id))
        fail("stale_state", "Attempt already started");

      const controller = new AbortController();
      const result = generate({
        model: context.roleVersion.model,
        system: context.roleVersion.instructions,
        prompt:
          options.resolvePrompt?.(context) ?? `Task ID: ${context.taskId}`,
        signal: controller.signal,
        timeoutMs: context.roleVersion.limits.seconds * 1000,
      });
      const runtime = { controller, result, tokens: null as number | null };
      // `events` reports failures; this only avoids an unhandled rejection.
      result.then(
        (value) => (runtime.tokens = value.tokens),
        () => {},
      );
      runtimes.set(context.id, runtime);
      return `ollama-${context.id}`;
    },

    async *events(context) {
      const runtime = runtimeFor(context);
      yield makeEvent(context, "Local model started");
      let reply: string;
      try {
        reply = (await runtime.result).text;
      } catch (error) {
        if (!runtime.controller.signal.aborted) throw error;
        reply = "Turn interrupted";
      }
      yield makeEvent(context, reply);
    },

    async interrupt(context) {
      runtimeFor(context).controller.abort();
    },

    async respond() {
      unsupported("approvals");
    },

    async resume() {
      return unsupported("resume");
    },

    async steer() {
      unsupported("steering");
    },

    async usage(context): Promise<Usage> {
      const tokens = runtimes.get(context.id)?.tokens ?? null;
      // Local inference has no provider charge.
      return { tokens, cost: tokens === null ? null : 0 };
    },
  };
}
