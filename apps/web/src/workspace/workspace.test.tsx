import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { fixtures } from "@relay/contracts";
import { fakeTransport } from "@relay/client";
import {
  FloatingToolbar,
  UsageMeterPanel,
  UsageMeterToggle,
  Workspace,
  YOU_OWNER,
  addBucketItem,
  appendDroppedText,
  buildProviderUsageSummaries,
  buildTaskTakeoverPatch,
  canTransitionTask,
  createRequestId,
  createWorkspaceFixtureClient,
  createWorkspaceFixtureSeed,
  formatCostUsd,
  formatTokenCount,
  getDraft,
  getModelContextLimit,
  getProviderGuidance,
  orderProjects,
  removeBucketItem,
  reorderProjectIds,
  setDraft,
  toggleStringInList,
} from "./index.ts";

describe("ui: workspace state and fixture harness", () => {
  test("normal mode has no fake data when snapshot is empty", async () => {
    const emptyClient = fakeTransport(fixtures(0));
    const snap = await emptyClient.request("GET /snapshot", {});
    expect(snap.projects).toEqual([]);
    expect(snap.tasks).toEqual([]);
    expect(snap.roles).toEqual([]);
    expect(snap.decisions).toEqual([]);

    const html = renderToStaticMarkup(<Workspace client={emptyClient} />);
    expect(html).toContain("Loading workspace");
    expect(html).not.toContain("Inventory App");
    expect(html).not.toContain("Fixture 1");
  });

  test("retains drafts per project independently", () => {
    let drafts = {};
    drafts = setDraft(drafts, "proj-a", { text: "Draft A", route: "role-1" });
    drafts = setDraft(drafts, "proj-b", { text: "Draft B", route: "auto" });

    expect(getDraft(drafts, "proj-a")).toEqual({
      text: "Draft A",
      route: "role-1",
    });
    expect(getDraft(drafts, "proj-b")).toEqual({
      text: "Draft B",
      route: "auto",
    });
    expect(getDraft(drafts, "proj-c")).toEqual({
      text: "",
      route: "auto",
    });
  });

  test("unavailable providers return explicit setup guidance", () => {
    const providers = [
      {
        provider: "codex",
        available: true,
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: true,
          usage: true,
          interactive: true,
        },
      },
      {
        provider: "claude-code",
        available: false,
        reason: "Credentials missing",
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: false,
          usage: false,
          interactive: true,
        },
      },
    ];

    expect(getProviderGuidance(providers, "codex").available).toBe(true);
    const claude = getProviderGuidance(providers, "claude-code");
    expect(claude.available).toBe(false);
    expect(claude.guidance).toContain("Credentials missing");
    expect(claude.guidance).toContain("claude-code");

    const unknown = getProviderGuidance(providers, "ollama");
    expect(unknown.available).toBe(false);
    expect(unknown.reason).toContain("not configured");
    expect(unknown.guidance).toContain("Configure");

    expect(getProviderGuidance(providers, "manual").available).toBe(true);
  });

  test("fixture client supports role update, task takeover, messaging, plan delegation and decisions", async () => {
    const seed = createWorkspaceFixtureSeed();
    const client = createWorkspaceFixtureClient(seed);
    const events: string[] = [];
    const stop = client.subscribe(seed.cursor, (e) => events.push(e.type));

    // Role update
    const updatedRole = await client.request("PATCH /roles/{id}", {
      requestId: createRequestId("r"),
      id: "role-inv-eng",
      revision: 0,
      changes: { provider: "claude-code", instructions: "Updated instructions" },
    });
    expect(updatedRole.revision).toBe(1);
    expect(updatedRole.provider).toBe("claude-code");

    // Task takeover
    const before = (await client.request("GET /snapshot", {})).tasks.find(
      (t) => t.id === "task-inv-1",
    )!;
    const taken = await client.request(
      "PATCH /tasks/{id}",
      buildTaskTakeoverPatch(before, createRequestId("t")),
    );
    expect(taken.owner).toBe(YOU_OWNER);
    expect(taken.revision).toBe(before.revision + 1);

    // Task message
    const msg = await client.request("POST /tasks/{id}/messages", {
      requestId: createRequestId("m"),
      id: "task-inv-1",
      audience: YOU_OWNER,
      body: "Taking this over locally.",
    });
    expect(msg.delivery).toBe("queued");

    // Decision resolution
    const dec = await client.request("POST /decisions/{id}/resolve", {
      requestId: createRequestId("d"),
      id: "dec-inv-1",
      revision: 0,
      attemptId: "att-inv-1",
      actionDigest:
        "Use 3 days of remaining stock as the low-stock alert threshold?",
      response: "grant",
    });
    expect(dec.response).toBe("grant");

    // Plan proposal + approval
    const plan = await client.request("POST /projects/{id}/plans", {
      requestId: createRequestId("p"),
      id: "proj-inventory",
      objective: "Add stock warning",
      steps: [
        {
          id: "s1",
          title: "Implement warning",
          owner: "role-inv-eng",
          criteria: ["Tests pass"],
          predecessors: [],
          scope: [],
          outputs: ["diff"],
        },
      ],
    });
    const approved = await client.request("POST /plans/{id}/approve", {
      requestId: createRequestId("pa"),
      id: plan.id,
      revision: plan.revision,
      fingerprint: "fp-1",
    });
    expect(approved.status).toBe("approved");

    stop();
    expect(events).toEqual([
      "role.changed",
      "task.changed",
      "message.changed",
      "decision.resolved",
      "plan.changed",
      "plan.changed",
    ]);
  });

  test("canTransitionTask respects contract state transitions", () => {
    const seed = createWorkspaceFixtureSeed();
    const running = seed.tasks.find((t) => t.id === "task-inv-1")!;
    expect(canTransitionTask(running, "review")).toBe(true);
    expect(canTransitionTask(running, "accepted")).toBe(false);
    expect(
      canTransitionTask(
        { ...running, execution: "manual", owner: YOU_OWNER },
        "accepted",
        "complete",
        YOU_OWNER,
      ),
    ).toBe(true);
  });

  test("orderProjects and reorderProjectIds preserve custom order and append new projects", () => {
    const seed = createWorkspaceFixtureSeed();
    const ids = seed.projects.map((p) => p.id);
    expect(ids.length).toBeGreaterThanOrEqual(2);
    const [first, second] = ids as [string, string];

    const reordered = reorderProjectIds(
      seed.projects,
      [],
      second,
      first,
      "before",
    );
    expect(reordered[0]).toBe(second);
    expect(reordered[1]).toBe(first);

    const sorted = orderProjects(seed.projects, reordered);
    expect(sorted.map((p) => p.id)).toEqual(reordered);

    // Moving first after second puts second first
    const movedAfter = reorderProjectIds(
      seed.projects,
      [],
      first,
      second,
      "after",
    );
    expect(movedAfter[0]).toBe(second);
    expect(movedAfter[1]).toBe(first);

    // Pause toggle adds and removes IDs cleanly
    const paused = toggleStringInList([], first);
    expect(paused).toEqual([first]);
    expect(toggleStringInList(paused, first)).toEqual([]);
  });

  test("bucket helpers add, deduplicate, remove, and format dropped text for prompt boxes", () => {
    let items = addBucketItem([], "  Fix login redirect  ", "drag");
    expect(items).toHaveLength(1);
    expect(items[0]?.text).toBe("Fix login redirect");
    expect(items[0]?.source).toBe("drag");

    // Blank strings are ignored
    expect(addBucketItem(items, "   ", "clipboard")).toHaveLength(1);

    // Adding a duplicate moves it to the top without creating duplicates
    items = addBucketItem(items, "Check API logs", "clipboard");
    items = addBucketItem(items, "Fix login redirect", "selection");
    expect(items.map((i) => i.text)).toEqual([
      "Fix login redirect",
      "Check API logs",
    ]);

    items = removeBucketItem(items, items[0]!.id);
    expect(items.map((i) => i.text)).toEqual(["Check API logs"]);

    // Appending dropped text into multiline composer vs single-line terminal prompt
    expect(appendDroppedText("", "Snippet A")).toBe("Snippet A");
    expect(appendDroppedText("Existing", "Snippet A")).toBe(
      "Existing\nSnippet A",
    );
    expect(
      appendDroppedText("git status", "line1\nline2", { singleLine: true }),
    ).toBe("git status line1 line2");

    // FloatingToolbar renders persistent bottom button
    const html = renderToStaticMarkup(<FloatingToolbar />);
    expect(html).toContain("Open toolbar");
    expect(html).toContain("Tools");
  });

  test("usage meter splits token usage and context counters by active providers", () => {
    const seed = createWorkspaceFixtureSeed();
    const now = "2026-12-16T00:00:00Z";
    const snap = {
      ...seed,
      attempts: [
        ...seed.attempts,
        {
          id: "att-claude-1",
          revision: 0,
          runId: "run-claude-1",
          taskId: "task-inv-2",
          execution: "managed" as const,
          roleVersion: {
            ...seed.roles.find((r) => r.id === "role-inv-lead")!,
            versionId: "rv-claude-1",
          },
          providerHandle: "claude-handle-1",
          state: "running" as const,
          lease: null,
          heartbeat: now,
          workspaceId: null,
          usage: { tokens: 150_000, cost: 0.42 },
          startedAt: now,
          endedAt: null,
          outcome: null,
          retryOf: null,
        },
        {
          id: "att-ollama-1",
          revision: 0,
          runId: "run-ollama-1",
          taskId: "task-fc-1",
          execution: "local" as const,
          roleVersion: {
            ...seed.roles[0]!,
            id: "role-ollama",
            projectId: "proj-forecast",
            provider: "ollama",
            model: "qwen2.5-coder:7b",
            versionId: "rv-ollama-1",
          },
          providerHandle: "ollama-handle-1",
          state: "running" as const,
          lease: null,
          heartbeat: now,
          workspaceId: null,
          usage: { tokens: 15_200, cost: 0 },
          startedAt: now,
          endedAt: null,
          outcome: null,
          retryOf: null,
        },
      ],
      sessions: [
        {
          id: "sess-codex-1",
          revision: 0,
          projectId: "proj-inventory",
          roleId: "role-inv-eng",
          runtimeIdentity: "tmux-1",
          verifiedAt: now,
          attachMode: "writer" as const,
          state: "running" as const,
        },
      ],
    };

    const providers = [
      {
        provider: "codex",
        available: true,
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: true,
          usage: true,
          interactive: true,
        },
      },
      {
        provider: "claude-code",
        available: true,
        capabilities: {
          approval: true,
          interrupt: true,
          resume: true,
          steer: false,
          usage: true,
          interactive: true,
        },
      },
      {
        provider: "ollama",
        available: true,
        capabilities: {
          approval: false,
          interrupt: true,
          resume: false,
          steer: false,
          usage: true,
          interactive: false,
        },
      },
    ];

    const workspaceOverview = buildProviderUsageSummaries(snap, providers);
    expect(workspaceOverview.activeProviderCount).toBe(3);
    expect(workspaceOverview.liveProviderCount).toBe(3);
    expect(workspaceOverview.totalTokens).toBe(166_400);
    expect(workspaceOverview.totalCost).toBeCloseTo(0.42, 4);

    const codex = workspaceOverview.providers.find((p) => p.provider === "codex")!;
    expect(codex.activeAttempts).toBe(1);
    expect(codex.activeSessions).toBe(1);
    expect(codex.totalTokens).toBe(1200);
    expect(codex.contextLimit).toBe(200_000);
    expect(codex.contextPercent).toBe(1);
    expect(codex.contextTone).toBe("normal");

    const claude = workspaceOverview.providers.find(
      (p) => p.provider === "claude-code",
    )!;
    expect(claude.totalTokens).toBe(150_000);
    expect(claude.contextPercent).toBe(75);
    expect(claude.contextTone).toBe("warn");

    const ollama = workspaceOverview.providers.find((p) => p.provider === "ollama")!;
    expect(ollama.contextLimit).toBe(16_384);
    expect(ollama.contextPercent).toBe(93);
    expect(ollama.contextTone).toBe("critical");
    expect(workspaceOverview.peakContextPercent).toBe(93);
    expect(workspaceOverview.peakContextTone).toBe("critical");

    // Project scope isolates attempts/sessions to the selected project
    const projectOverview = buildProviderUsageSummaries(snap, providers, {
      projectId: "proj-inventory",
    });
    expect(projectOverview.liveProviderCount).toBe(2);
    expect(projectOverview.totalTokens).toBe(151_200);
    expect(
      projectOverview.providers.find((p) => p.provider === "ollama")?.totalTokens,
    ).toBeNull();

    const strictProjectOverview = buildProviderUsageSummaries(snap, providers, {
      projectId: "proj-inventory",
      includeIdleAvailable: false,
    });
    expect(strictProjectOverview.providers.map((p) => p.provider)).toEqual([
      "codex",
      "claude-code",
    ]);

    // Formatting helpers
    expect(formatTokenCount(1200)).toBe("1.2k");
    expect(formatTokenCount(150_000)).toBe("150k");
    expect(formatTokenCount(1_500_000)).toBe("1.5M");
    expect(formatTokenCount(null)).toBe("—");
    expect(formatCostUsd(0, "ollama")).toBe("Local ($0)");
    expect(formatCostUsd(0.0042)).toBe("$0.0042");
    expect(formatCostUsd(0.42)).toBe("$0.42");
    expect(getModelContextLimit("ollama", "llama3")).toBe(16_384);
    expect(getModelContextLimit("claude-code", "claude-sonnet")).toBe(200_000);

    // Toggle button & collapsible panel rendering
    const toggleHtml = renderToStaticMarkup(
      <UsageMeterToggle
        open={false}
        overview={workspaceOverview}
        onToggle={() => {}}
      />,
    );
    expect(toggleHtml).toContain("Usage");
    expect(toggleHtml).toContain("166k tok");
    expect(toggleHtml).toContain("93% ctx");

    const closedPanelHtml = renderToStaticMarkup(
      <UsageMeterPanel
        open={false}
        overview={workspaceOverview}
        scope="workspace"
        canScopeToProject={true}
        projectName="Inventory App"
        onScopeChange={() => {}}
        onClose={() => {}}
      />,
    );
    expect(closedPanelHtml).toBe("");

    const openPanelHtml = renderToStaticMarkup(
      <UsageMeterPanel
        open={true}
        overview={workspaceOverview}
        scope="workspace"
        canScopeToProject={true}
        projectName="Inventory App"
        onScopeChange={() => {}}
        onClose={() => {}}
      />,
    );
    expect(openPanelHtml).toContain("Usage &amp; context");
    expect(openPanelHtml).toContain("Codex");
    expect(openPanelHtml).toContain("Claude Code");
    expect(openPanelHtml).toContain("Ollama");
    expect(openPanelHtml).toContain("150k");
    expect(openPanelHtml).toContain("93%");
  });
});
