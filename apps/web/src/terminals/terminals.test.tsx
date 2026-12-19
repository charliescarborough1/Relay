import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  OpenFoldersBar,
  TerminalGrid,
  buildLayoutSavePayload,
  buildOpenWorkingFolders,
  buildProjectRoleGroups,
  createTerminalsFixtureClient,
  createTerminalsFixtureSeed,
  defaultProjectLayout,
  effectivePaneCount,
  filterVisibleWorkingFolders,
  findSessionForPane,
  formatFolderShort,
  getProjectActiveAgents,
  inferPaneKind,
  isMobileViewport,
  isMultiLinePaste,
  isSessionMissingOrStopped,
  parentFolderPath,
  resolveProfileIdForRole,
  swapPaneTarget,
} from "./index.ts";

describe("ui: terminals model and grid", () => {
  test("supports choosing two projects in one grid via swapPaneTarget", () => {
    const seed = createTerminalsFixtureSeed();
    const layout = defaultProjectLayout("proj-inventory", seed.roles);
    expect(layout.count).toBe(2);

    const swapped = swapPaneTarget(
      layout.panes,
      1,
      "proj-forecast",
      "role-fc-eng",
      seed.roles,
    );
    expect(swapped[0]?.projectId).toBe("proj-inventory");
    expect(swapped[1]?.projectId).toBe("proj-forecast");
    expect(swapped[1]?.roleId).toBe("role-fc-eng");
    expect(swapped[1]?.kind).toBe("session");

    const groups = buildProjectRoleGroups(seed.projects, seed.roles);
    expect(groups.length).toBeGreaterThanOrEqual(2);
  });

  test("distinguishes interactive, managed activity, and local model pane kinds", () => {
    const seed = createTerminalsFixtureSeed();
    expect(
      inferPaneKind(seed.roles.find((r) => r.id === "role-inv-eng")),
    ).toBe("session");
    expect(
      inferPaneKind(seed.roles.find((r) => r.id === "role-inv-design")),
    ).toBe("activity");
    expect(
      inferPaneKind(seed.roles.find((r) => r.id === "role-inv-review")),
    ).toBe("local");
  });

  test("mobile defaults to one pane regardless of desktop layout", () => {
    expect(isMobileViewport(390)).toBe(true);
    expect(isMobileViewport(1440)).toBe(false);
    expect(effectivePaneCount(4, true, null)).toBe(1);
    expect(effectivePaneCount(4, false, null)).toBe(4);
    expect(effectivePaneCount(4, false, 2)).toBe(1);
  });

  test("missing or stopped sessions are detected for reconnect/restart prompt", () => {
    const seed = createTerminalsFixtureSeed();
    const running = findSessionForPane(
      seed.sessions,
      "proj-inventory",
      "role-inv-eng",
    );
    expect(isSessionMissingOrStopped(running)).toBe(false);

    const interrupted = findSessionForPane(
      seed.sessions,
      "proj-forecast",
      "role-fc-eng",
    );
    expect(isSessionMissingOrStopped(interrupted)).toBe(true);
    expect(isSessionMissingOrStopped(null)).toBe(true);
  });

  test("multi-line paste detection flags newlines", () => {
    expect(isMultiLinePaste("single line")).toBe(false);
    expect(isMultiLinePaste("line 1\nline 2")).toBe(true);
    expect(isMultiLinePaste("line 1\r\nline 2")).toBe(true);
  });

  test("fixture client reconnects, starts sessions, and persists per-project layout without implicit launch", async () => {
    const seed = createTerminalsFixtureSeed();
    const client = createTerminalsFixtureClient(seed);

    // Initial snapshot has 2 sessions; reading snapshot does not start/stop any
    const snapBefore = await client.request("GET /snapshot", {});
    expect(snapBefore.sessions).toHaveLength(2);

    // Reconnect interrupted session as writer
    const attach = await client.request("POST /sessions/{id}/attach", {
      requestId: "att-1",
      id: "sess-fc-eng",
      revision: 0,
      mode: "writer",
    });
    expect(attach.lease?.holder).toBe("browser");

    // Persist layout
    const layout = defaultProjectLayout("proj-inventory", seed.roles);
    const saved = await client.request(
      "PUT /projects/{id}/layout",
      buildLayoutSavePayload("proj-inventory", 0, layout, "lay-1"),
    );
    expect(saved.panes).toHaveLength(2);
  });

  test("resolveProfileIdForRole maps claude, codex, agy, and ollama to interactive profiles", () => {
    const templateRole = createTerminalsFixtureSeed().roles[0]!;

    expect(resolveProfileIdForRole({ ...templateRole, provider: "claude" })).toBe("claude");
    expect(resolveProfileIdForRole({ ...templateRole, provider: "claude-code" })).toBe("claude");
    expect(resolveProfileIdForRole({ ...templateRole, provider: "codex" })).toBe("codex");
    expect(resolveProfileIdForRole({ ...templateRole, provider: "agy" })).toBe("agy");
    expect(resolveProfileIdForRole({ ...templateRole, provider: "antigravity" })).toBe("agy");
    expect(resolveProfileIdForRole({ ...templateRole, provider: "ollama", model: "qwen2.5-coder:7b" })).toBe("ollama");
    expect(resolveProfileIdForRole({ ...templateRole, provider: "manual" })).toBe("fixture");
    expect(resolveProfileIdForRole(undefined)).toBe("fixture");
  });

  test("4-pane layout can target four distinct interactive CLI roles simultaneously", () => {
    const templateRole = createTerminalsFixtureSeed().roles[0]!;
    const fourRoles = [
      {
        ...templateRole,
        id: "role-claude",
        projectId: "proj-quad",
        name: "Claude Engineer",
        provider: "claude",
        model: "claude-sonnet",
        execution: "interactive" as const,
      },
      {
        ...templateRole,
        id: "role-codex",
        projectId: "proj-quad",
        name: "Codex Reviewer",
        provider: "codex",
        model: "codex-default",
        execution: "interactive" as const,
      },
      {
        ...templateRole,
        id: "role-agy",
        projectId: "proj-quad",
        name: "Antigravity Architect",
        provider: "agy",
        model: "gemini-pro",
        execution: "interactive" as const,
      },
      {
        ...templateRole,
        id: "role-ollama",
        projectId: "proj-quad",
        name: "Local Ollama Coder",
        provider: "ollama",
        model: "qwen2.5-coder:7b",
        execution: "interactive" as const,
      },
    ];

    const layout = defaultProjectLayout("proj-quad", fourRoles);
    expect(layout.panes).toHaveLength(4);
    expect(layout.panes.map((p) => p.roleId)).toEqual([
      "role-claude",
      "role-codex",
      "role-agy",
      "role-ollama",
    ]);
    expect(layout.panes.map((p) => p.kind)).toEqual([
      "session",
      "session",
      "session",
      "session",
    ]);
    const savedPayload = buildLayoutSavePayload(
      "proj-quad",
      0,
      { ...layout, count: 4 },
      "lay-quad",
    );
    expect(savedPayload.panes).toHaveLength(4);
    expect(fourRoles.map((r) => resolveProfileIdForRole(r))).toEqual([
      "claude",
      "codex",
      "agy",
      "ollama",
    ]);
  });

  test("TerminalGrid renders safely during SSR", () => {
    const client = createTerminalsFixtureClient();
    const html = renderToStaticMarkup(<TerminalGrid client={client} />);
    expect(html).toContain("Loading terminals");
  });

  test("buildOpenWorkingFolders sorts active folders first and tracks moved subfolders", async () => {
    const seed = createTerminalsFixtureSeed();
    const client = createTerminalsFixtureClient(seed);

    const initialFolders = buildOpenWorkingFolders(seed);
    expect(initialFolders[0]?.isActive).toBe(true);
    expect(initialFolders[0]?.path).toBe("/synthetic/inventory-app");
    expect(
      initialFolders[0]?.agents.some((a) => a.roleId === "role-inv-eng"),
    ).toBe(true);

    // Move active session to a subfolder of the inventory project
    const moved = await client.request("POST /sessions/{id}/move", {
      requestId: "move-1",
      id: "sess-inv-eng",
      revision: 0,
      cwd: "/synthetic/inventory-app/packages/phase-2",
    });
    expect(moved.cwd).toBe("/synthetic/inventory-app/packages/phase-2");
    expect(moved.state).toBe("running");

    const updatedSnap = await client.request("GET /snapshot", {});
    const updatedFolders = buildOpenWorkingFolders(updatedSnap);
    const phase2Folder = updatedFolders.find(
      (f) => f.path === "/synthetic/inventory-app/packages/phase-2",
    );
    expect(phase2Folder).toBeDefined();
    expect(phase2Folder?.label).toBe("phase-2");
    expect(phase2Folder?.isActive).toBe(true);

    // Active agents inside a subfolder still roll up to the parent project
    const projAgents = getProjectActiveAgents(updatedSnap, "proj-inventory");
    expect(projAgents.some((a) => a.roleId === "role-inv-eng")).toBe(true);
  });

  test("formatFolderShort and parentFolderPath handle home and nested paths", () => {
    expect(formatFolderShort("/Users/you/dev/relay/apps/web")).toBe(
      "…/apps/web",
    );
    expect(formatFolderShort("/Users/you/dev")).toBe("~/dev");
    expect(parentFolderPath("/Users/you/dev/relay/apps/web")).toBe(
      "/Users/you/dev/relay/apps",
    );
    expect(parentFolderPath("/")).toBe("/");
  });

  test("OpenFoldersBar renders active folder badges and move button", () => {
    const seed = createTerminalsFixtureSeed();
    const folders = buildOpenWorkingFolders(seed);
    const html = renderToStaticMarkup(
      <OpenFoldersBar
        folders={folders}
        focusedFolder={folders[0]?.path ?? null}
        focusedRoleName="Engineer"
        canMoveFocused={true}
        onFocusAgent={() => {}}
        onQuickMoveFocusedToFolder={() => {}}
        onOpenMoveDialog={() => {}}
      />,
    );
    expect(html).toContain("Working folders");
    expect(html).toContain("1 active");
    expect(html).toContain("relay-folder-agent-dot");
    expect(html).toContain("Move folder");
  });

  test("filterVisibleWorkingFolders hides paused project badges until resumed", () => {
    const seed = createTerminalsFixtureSeed();
    const folders = buildOpenWorkingFolders(seed);
    expect(folders.some((f) => f.projectId === "proj-inventory")).toBe(true);

    const paused = filterVisibleWorkingFolders(folders, ["proj-inventory"]);
    expect(paused.some((f) => f.projectId === "proj-inventory")).toBe(false);
    expect(paused.length).toBeLessThan(folders.length);

    const pausedHtml = renderToStaticMarkup(
      <OpenFoldersBar
        folders={paused}
        focusedFolder={null}
        focusedRoleName="Engineer"
        canMoveFocused={false}
        onFocusAgent={() => {}}
        onQuickMoveFocusedToFolder={() => {}}
        onOpenMoveDialog={() => {}}
      />,
    );
    expect(pausedHtml).not.toContain("Inventory App");

    const resumed = filterVisibleWorkingFolders(folders, []);
    expect(resumed.some((f) => f.projectId === "proj-inventory")).toBe(true);
  });
});
