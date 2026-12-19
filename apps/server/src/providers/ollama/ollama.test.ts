import { expect, test } from "vitest";
import {
  attempt as attemptSchema,
  fixtures,
  type Event,
} from "@relay/contracts";
import { createOllamaProvider } from "./index.ts";

const line = (value: unknown) => JSON.stringify(value) + "\n";
const reply =
  line({ message: { content: "Write " } }) +
  line({ message: { content: "tests." } }) +
  line({ done: true, prompt_eval_count: 10, eval_count: 5 });

function fake(
  options: {
    models?: unknown[];
    chat?: (signal: AbortSignal) => Promise<Response> | Response;
  } = {},
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/api/tags"))
      return Response.json({
        models: options.models ?? [{ name: "tiny:latest" }],
      });
    return options.chat ? options.chat(init.signal!) : new Response(reply);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
const ask = { model: "tiny", system: "s", prompt: "p" };
const never = () => new Promise<Response>(() => {});

function attempt(overrides: Record<string, unknown> = {}) {
  const role = fixtures().roles[0]!;
  return attemptSchema.parse({
    id: "attempt-1",
    revision: 0,
    runId: "run-1",
    taskId: "task-1",
    execution: "local",
    roleVersion: { ...role, versionId: "v1", model: "tiny", ...overrides },
    providerHandle: null,
    state: "starting",
    lease: null,
    heartbeat: null,
    workspaceId: null,
    usage: { tokens: null, cost: null },
    startedAt: null,
    endedAt: null,
    outcome: null,
    retryOf: null,
  });
}

test.each([
  "http://example.com:11434",
  "http://192.168.1.5:11434",
  "http://127.0.0.1.example.com",
  "http://127.0.0.1@example.com",
  "https://127.0.0.1:11434",
  "http://0.0.0.0:11434",
  "http://127.0.0.1:11434/proxy",
  "nonsense",
])("rejects non-loopback or odd URL %s", (baseUrl) => {
  expect(() => createOllamaProvider({ baseUrl })).toThrow();
});

test("streams a local reply without offering tools or following redirects", async () => {
  const { fetch, calls } = fake();
  const deltas: string[] = [];
  const provider = createOllamaProvider({
    fetch,
    baseUrl: "http://localhost:11434",
  });
  await expect(
    provider.generate({ ...ask, onDelta: (d) => deltas.push(d) }),
  ).resolves.toEqual({
    text: "Write tests.",
    model: "tiny:latest",
    tokens: 15,
  });
  expect(deltas).toEqual(["Write ", "tests."]);
  expect(calls.map((c) => c.url)).toEqual([
    "http://127.0.0.1:11434/api/tags",
    "http://127.0.0.1:11434/api/chat",
  ]);
  expect(calls.every((c) => c.init.redirect === "error")).toBe(true);
  expect(JSON.parse(calls[1]!.init.body as string)).not.toHaveProperty("tools");
});

test("health is honest about server and model", async () => {
  const down = (async () => {
    throw new TypeError("ECONNREFUSED");
  }) as typeof fetch;
  expect(await createOllamaProvider({ fetch: down }).health()).toMatchObject({
    available: false,
    reason: "Cannot reach local Ollama",
  });
  for (const [models, model] of [
    [[], undefined],
    [[{ name: "other:latest" }], "tiny"],
    [[{ name: "big:cloud" }, { name: "x", remote_host: "h" }], undefined],
  ] as const)
    expect(
      await createOllamaProvider({
        ...fake({ models: [...models] }),
        model,
      }).health(),
    ).toMatchObject({ available: false });
  expect(
    await createOllamaProvider({ ...fake(), model: "tiny" }).health(),
  ).toMatchObject({
    available: true,
    capabilities: { approval: false, steer: false, interrupt: true },
  });
});

test("missing and cloud models never reach chat", async () => {
  const { fetch, calls } = fake({
    models: [{ name: "proxy:latest", remote_model: "m" }],
  });
  const provider = createOllamaProvider({ fetch });
  await expect(provider.generate({ ...ask, model: "proxy" })).rejects.toThrow(
    "not installed",
  );
  await expect(
    provider.generate({ ...ask, model: "gpt-oss:120b-cloud" }),
  ).rejects.toMatchObject({ code: "denied_scope" });
  expect(calls.some((c) => c.url.endsWith("/api/chat"))).toBe(false);
});

test.each([
  [
    line({ message: { tool_calls: [{ function: { name: "shell" } }] } }),
    "tools",
  ],
  [line({ message: { content: "half" } }), "cut off"],
  [line({ done: true }), "empty"],
  [line({ error: "boom" }), "generation error"],
  ["not json\n", "Unreadable"],
])("fails closed on %s", async (body, message) => {
  const provider = createOllamaProvider(
    fake({ chat: () => new Response(body) }),
  );
  await expect(provider.generate(ask)).rejects.toThrow(message);
});

test("times out, cancels, and frees the single generation slot", async () => {
  let hang = true;
  const { fetch, calls } = fake({
    chat: () => (hang ? never() : new Response(reply)),
  });
  const provider = createOllamaProvider({ fetch });
  await expect(provider.generate({ ...ask, timeoutMs: 20 })).rejects.toThrow(
    "timed out",
  );

  const first = new AbortController();
  const running = provider.generate({ ...ask, signal: first.signal });
  const queued = provider.generate(ask);
  await new Promise((r) => setTimeout(r, 20));
  const before = calls.length;
  hang = false;
  expect(calls.length).toBe(before); // the second waits its turn
  first.abort();
  await expect(running).rejects.toThrow("cancelled");
  await expect(queued).resolves.toMatchObject({ text: "Write tests." });
});

test("runs a text attempt and can be interrupted", async () => {
  const provider = createOllamaProvider(fake());
  const context = attempt();
  await provider.start(context);
  const events: Event[] = [];
  for await (const event of provider.events(context)) events.push(event);
  expect(events.map((e) => e.data.summary)).toEqual([
    "Local model started",
    "Write tests.",
  ]);
  expect(await provider.usage(context)).toEqual({ tokens: 15, cost: 0 });

  const stuck = createOllamaProvider(fake({ chat: never }));
  await stuck.start(context);
  await stuck.interrupt(context);
  const seen: string[] = [];
  for await (const event of stuck.events(context))
    seen.push(event.data.summary);
  expect(seen.at(-1)).toBe("Turn interrupted");
});

test("refuses tool, shell and interactive requests", async () => {
  const { fetch, calls } = fake();
  const provider = createOllamaProvider({ fetch });
  await expect(
    provider.start(attempt({ policy: ["shell"] })),
  ).rejects.toMatchObject({ code: "unsupported" });
  await expect(
    provider.start({ ...attempt(), execution: "interactive" }),
  ).rejects.toMatchObject({ code: "unsupported" });
  for (const call of [
    provider.resume(attempt()),
    provider.steer(attempt(), "x"),
    provider.respond(attempt(), {} as never),
  ])
    await expect(call).rejects.toMatchObject({ code: "unsupported" });
  expect(calls).toEqual([]);
});
