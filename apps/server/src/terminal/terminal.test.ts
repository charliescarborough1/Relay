import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { httpTransport } from "@relay/client";
import { createAuth, type Auth } from "../auth/index.ts";
import { registry } from "../bootstrap/registry.ts";
import { createServer } from "../bootstrap/server.ts";
import { createApi } from "../http/index.ts";
import { openStore, type Store } from "../store/index.ts";
import {
  createTerminalRoutes,
  parseRuntimeIdentity,
  TerminalManager,
} from "./index.ts";

let root: string;
let socketDir: string;
let webDir: string;
let dbPath: string;
let projectDirA: string;
let projectDirB: string;
let store: Store;
let auth: Auth;
let manager: TerminalManager;
let app: Awaited<ReturnType<typeof createServer>>;
let base: string;
let time: number;

function browser() {
  const jar = { cookie: "" };
  const headers = () => ({ origin: base, cookie: jar.cookie });
  const send: typeof fetch = async (url, init) => {
    const response = await fetch(url, {
      ...init,
      headers: { ...headers(), ...(init?.headers as object) },
    });
    const set = response.headers.get("set-cookie");
    if (set) jar.cookie = set.split(";")[0]!;
    return response;
  };
  class Socket extends WebSocket {
    constructor(url: string | URL) {
      super(url, { headers: headers() } as never);
    }
  }
  const client = httpTransport({
    baseUrl: base,
    fetch: send,
    WebSocket: Socket,
    retryMs: 5,
  });
  return { jar, headers, client, send, Socket };
}

async function paired() {
  const tab = browser();
  await tab.client.pair(auth.issueCode());
  return tab;
}

async function startService() {
  store = openStore(dbPath, { now: () => time });
  auth = createAuth({ now: () => time });
  manager = new TerminalManager({
    store,
    auth,
    socketDir,
    now: () => time,
  });
  manager.reconcileAll();
  registry.routes.http = createApi({ store, auth });
  registry.routes.terminal = createTerminalRoutes({ manager, auth });
  app = await createServer(webDir);
  base = await app.listen({ host: "127.0.0.1", port: 0 });
}

async function stopService() {
  await app.close();
  manager.dispose();
  store.close();
  delete registry.routes.http;
  delete registry.routes.terminal;
}

async function waitFor(
  description: string,
  check: () => boolean,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function connectTerminal(
  tab: ReturnType<typeof browser>,
  sessionId: string,
  ticket: string,
) {
  const ws = new tab.Socket(
    base.replace(/^http/, "ws") + `/api/v1/terminal/${sessionId}`,
  );
  let output = "";
  const controlMessages: Array<Record<string, unknown>> = [];
  let closed: { code: number; reason: string } | null = null;
  let opened = false;

  ws.addEventListener("open", () => {
    opened = true;
    ws.send(JSON.stringify({ ticket }));
  });
  ws.addEventListener("message", async (event) => {
    if (typeof event.data === "string") {
      controlMessages.push(JSON.parse(event.data) as Record<string, unknown>);
      return;
    }
    const buf =
      event.data instanceof Blob
        ? Buffer.from(await event.data.arrayBuffer())
        : Buffer.from(event.data as ArrayBuffer);
    output += buf.toString("utf8");
  });
  ws.addEventListener("close", (event) => {
    closed = { code: event.code, reason: event.reason };
  });

  return {
    ws,
    output: () => output,
    controls: () => controlMessages,
    closed: () => closed,
    opened: () => opened,
    sendBytes: (text: string) => ws.send(Buffer.from(text, "utf8")),
    sendControl: (msg: Record<string, unknown>) => ws.send(JSON.stringify(msg)),
  };
}

async function setupProjectAndRole(
  client: ReturnType<typeof browser>["client"],
  key: string,
  folder: string | null,
  trust: "metadata" | "read" | "isolated" = "read",
) {
  const project = await client.request("POST /projects", {
    requestId: `proj-${key}`,
    name: `Project ${key}`,
    source: folder
      ? {
          kind: "folder",
          canonicalFolder: folder,
          repoIdentity: null,
          available: true,
        }
      : {
          kind: "manual",
          canonicalFolder: null,
          repoIdentity: null,
          available: true,
        },
  });
  const updated =
    trust === "metadata"
      ? project
      : await client.request("PATCH /projects/{id}", {
          requestId: `trust-${key}`,
          id: project.id,
          revision: project.revision,
          changes: { trust },
        });
  const role = await client.request("POST /projects/{id}/roles", {
    requestId: `role-${key}`,
    id: updated.id,
    role: {
      name: `Role ${key}`,
      provider: "fixture",
      model: "none",
      instructions: "",
      capabilities: {
        approval: false,
        interrupt: true,
        resume: false,
        steer: false,
        usage: false,
        interactive: true,
      },
      policy: [],
      limits: { seconds: 60, turns: 10 },
      execution: "interactive",
    },
  });
  return { project: updated, role };
}

beforeEach(async () => {
  time = Date.now();
  // Short path under /tmp so macOS Unix-domain socket paths stay well under 104 bytes.
  root = realpathSync(mkdtempSync("/tmp/relay-term-"));
  socketDir = join(root, "sock");
  webDir = join(root, "web");
  dbPath = join(root, "relay.db");
  projectDirA = join(root, "proj-a");
  projectDirB = join(root, "proj-b");
  mkdirSync(join(webDir, "assets"), { recursive: true });
  mkdirSync(projectDirA, { recursive: true });
  mkdirSync(projectDirB, { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<title>Relay</title>");
  await startService();
});

afterEach(async () => {
  // Clean up any surviving tmux servers created by tests inside socketDir.
  if (existsSync(dbPath)) {
    try {
      const snap = store.snapshot();
      for (const s of snap.sessions) {
        const id = parseRuntimeIdentity(s.runtimeIdentity);
        if (id) {
          try {
            execFileSync(
              "tmux",
              ["-u", "-f", "/dev/null", "-S", join(socketDir, id.socketName), "kill-server"],
              { stdio: "ignore", timeout: 2000 },
            );
          } catch {
            // Already stopped.
          }
        }
      }
    } catch {
      // Store may already be closed.
    }
  }
  await stopService().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

describe("runtime: persistent interactive terminal sessions (R-11)", () => {
  test("validates launch profiles, trust, cwd, and has no automatic shell fallback", async () => {
    const tab = await paired();
    const { project: metaProject, role: metaRole } = await setupProjectAndRole(
      tab.client,
      "meta",
      projectDirA,
      "metadata",
    );
    await expect(
      tab.client.request("POST /sessions", {
        requestId: "s-meta",
        projectId: metaProject.id,
        roleId: metaRole.id,
        profileId: "fixture",
      }),
    ).rejects.toMatchObject({ status: 403, code: "denied_scope" });

    const { project: manualProject, role: manualRole } =
      await setupProjectAndRole(tab.client, "manual", null, "read");
    await expect(
      tab.client.request("POST /sessions", {
        requestId: "s-manual",
        projectId: manualProject.id,
        roleId: manualRole.id,
        profileId: "fixture",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_input" });

    const { project: okProject, role: okRole } = await setupProjectAndRole(
      tab.client,
      "ok",
      projectDirB,
      "read",
    );
    await expect(
      tab.client.request("POST /sessions", {
        requestId: "s-bad-profile",
        projectId: okProject.id,
        roleId: okRole.id,
        profileId: "bash",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_input" });

    await expect(
      tab.client.request("POST /sessions", {
        requestId: "s-cross-role",
        projectId: okProject.id,
        roleId: metaRole.id,
        profileId: "fixture",
      }),
    ).rejects.toMatchObject({ status: 403, code: "denied_scope" });
  });

  test("reconnects across detach and service restart, supports UTF-8 and resize, and stops explicitly", async () => {
    const tab = await paired();
    const { project, role } = await setupProjectAndRole(
      tab.client,
      "a",
      projectDirA,
      "read",
    );

    const session = await tab.client.request("POST /sessions", {
      requestId: "create-1",
      projectId: project.id,
      roleId: role.id,
      profileId: "fixture",
    });
    expect(session.state).toBe("running");
    const identity = parseRuntimeIdentity(session.runtimeIdentity);
    expect(identity).not.toBeNull();
    expect(lstatSync(socketDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(socketDir, identity!.socketName)).isSocket()).toBe(true);

    // Idempotent duplicate POST /sessions returns the same session.
    const duplicate = await tab.client.request("POST /sessions", {
      requestId: "create-1",
      projectId: project.id,
      roleId: role.id,
      profileId: "fixture",
    });
    expect(duplicate.id).toBe(session.id);

    const attach1 = await tab.client.request("POST /sessions/{id}/attach", {
      requestId: "att-1",
      id: session.id,
      revision: session.revision,
      mode: "writer",
    });
    expect(attach1.lease).not.toBeNull();

    const conn1 = connectTerminal(tab, session.id, attach1.ticket);
    await waitFor("fixture ready", () =>
      conn1.output().includes(`fixture ready pid=${identity!.panePid}`),
    );
    expect(conn1.output()).toContain(projectDirA);

    conn1.sendBytes("echo café 雪 ✓\r");
    await waitFor("utf8 echo", () =>
      conn1.output().includes("fixture echo 1 café 雪 ✓"),
    );

    conn1.sendControl({ type: "resize", cols: 104, rows: 34 });
    await waitFor("resize", () => conn1.output().includes("fixture size 104x34"));

    conn1.sendControl({ type: "detach" });
    await waitFor("detach close", () => conn1.closed() !== null);
    expect(conn1.closed()?.code).toBe(1000);

    // Full service restart: SQLite + surviving tmux server on private socket.
    await stopService();
    await startService();

    const tab2 = await paired();
    const snap = await tab2.client.request("GET /snapshot", {});
    const survived = snap.sessions.find((s) => s.id === session.id)!;
    expect(survived.state).toBe("running");

    const attach2 = await tab2.client.request("POST /sessions/{id}/attach", {
      requestId: "att-2",
      id: survived.id,
      revision: survived.revision,
      mode: "writer",
    });
    const conn2 = connectTerminal(tab2, survived.id, attach2.ticket);
    await waitFor("redraw after restart", () =>
      conn2.output().includes("fixture echo 1 café 雪 ✓"),
    );
    conn2.sendBytes("status\r");
    await waitFor("preserved process state", () =>
      conn2
        .output()
        .includes(`fixture status pid=${identity!.panePid} echoes=1`),
    );

    // Explicit stop rejects wrong identity, succeeds with matching identity.
    await expect(
      tab2.client.request("POST /sessions/{id}/stop", {
        requestId: "stop-wrong",
        id: survived.id,
        revision: survived.revision,
        runtimeIdentity: "tmux:wrong:$99:%99:99999",
      }),
    ).rejects.toMatchObject({ status: 403, code: "denied_scope" });

    const stopped = await tab2.client.request("POST /sessions/{id}/stop", {
      requestId: "stop-ok",
      id: survived.id,
      revision: survived.revision,
      runtimeIdentity: survived.runtimeIdentity,
    });
    expect(stopped.state).toBe("cancelled");
    await waitFor("socket closed on stop", () => conn2.closed() !== null);
    expect(existsSync(join(socketDir, identity!.socketName))).toBe(false);
  }, 15_000);

  test("enforces one writer lease, read-only viewers, and prevents cross-pane input", async () => {
    const tab = await paired();
    const { project: pA, role: rA } = await setupProjectAndRole(
      tab.client,
      "pa",
      projectDirA,
      "read",
    );
    const { project: pB, role: rB } = await setupProjectAndRole(
      tab.client,
      "pb",
      projectDirB,
      "read",
    );

    const sessionA = await tab.client.request("POST /sessions", {
      requestId: "sa",
      projectId: pA.id,
      roleId: rA.id,
      profileId: "fixture",
    });
    const sessionB = await tab.client.request("POST /sessions", {
      requestId: "sb",
      projectId: pB.id,
      roleId: rB.id,
      profileId: "fixture",
    });

    const writerA = await tab.client.request("POST /sessions/{id}/attach", {
      requestId: "wa",
      id: sessionA.id,
      revision: sessionA.revision,
      mode: "writer",
    });
    // Second writer on sessionA is rejected while lease is active.
    await expect(
      tab.client.request("POST /sessions/{id}/attach", {
        requestId: "wa-2",
        id: sessionA.id,
        revision: sessionA.revision,
        mode: "writer",
      }),
    ).rejects.toMatchObject({ status: 409, code: "stale_state" });

    // Viewer can attach, sees output, but cannot write or resize.
    const viewerA = await tab.client.request("POST /sessions/{id}/attach", {
      requestId: "va",
      id: sessionA.id,
      revision: sessionA.revision,
      mode: "viewer",
    });
    expect(viewerA.lease).toBeNull();

    const writerB = await tab.client.request("POST /sessions/{id}/attach", {
      requestId: "wb",
      id: sessionB.id,
      revision: sessionB.revision,
      mode: "writer",
    });

    const connWriterA = connectTerminal(tab, sessionA.id, writerA.ticket);
    const connViewerA = connectTerminal(tab, sessionA.id, viewerA.ticket);
    const connWriterB = connectTerminal(tab, sessionB.id, writerB.ticket);

    await waitFor("all ready", () =>
      connWriterA.output().includes("fixture ready") &&
      connViewerA.output().includes("fixture ready") &&
      connWriterB.output().includes("fixture ready"),
    );

    connViewerA.sendBytes("echo from-viewer\r");
    await waitFor("viewer input rejected", () =>
      connViewerA.controls().some((c) => c.code === "denied_scope"),
    );
    connWriterA.sendBytes("echo only-A\r");
    await waitFor("A echoed", () =>
      connWriterA.output().includes("fixture echo 1 only-A") &&
      connViewerA.output().includes("fixture echo 1 only-A"),
    );

    connWriterB.sendBytes("status\r");
    await waitFor("B status", () =>
      connWriterB.output().includes("echoes=0"),
    );
    expect(connWriterB.output()).not.toContain("only-A");
    expect(connWriterA.output()).not.toContain("from-viewer");

    // Releasing lease lets another writer attach.
    connWriterA.sendControl({ type: "lease", lease: null });
    await new Promise((r) => setTimeout(r, 30));
    const writerA2 = await tab.client.request("POST /sessions/{id}/attach", {
      requestId: "wa-3",
      id: sessionA.id,
      revision: sessionA.revision,
      mode: "writer",
    });
    expect(writerA2.lease).not.toBeNull();

    connWriterA.sendControl({ type: "detach" });
    connViewerA.sendControl({ type: "detach" });
    connWriterB.sendControl({ type: "detach" });
  }, 15_000);

  test("distinguishes process exit from task completion and shows interrupted session after host reboot", async () => {
    const tab = await paired();
    const { project, role } = await setupProjectAndRole(
      tab.client,
      "exit",
      projectDirA,
      "read",
    );
    const task = await tab.client.request("POST /projects/{id}/tasks", {
      requestId: "t-1",
      id: project.id,
      task: {
        id: "task-exit-check",
        owner: role.id,
        criteria: ["Check process exit"],
        predecessors: [],
        scope: ["apps/server/src/terminal"],
        outputs: [],
        title: "Verify exit",
      },
      execution: "interactive",
      status: "ready",
    });

    const s1 = await tab.client.request("POST /sessions", {
      requestId: "s-exit-0",
      projectId: project.id,
      roleId: role.id,
      profileId: "fixture",
    });
    const att1 = await tab.client.request("POST /sessions/{id}/attach", {
      requestId: "att-exit-0",
      id: s1.id,
      revision: s1.revision,
      mode: "writer",
    });
    const conn1 = connectTerminal(tab, s1.id, att1.ticket);
    await waitFor("ready s1", () => conn1.output().includes("fixture ready"));

    conn1.sendBytes("exit 0\r");
    await waitFor("exit close s1", () => conn1.closed() !== null);

    const snap1 = await tab.client.request("GET /snapshot", {});
    const afterS1 = snap1.sessions.find((s) => s.id === s1.id)!;
    const afterTask = snap1.tasks.find((t) => t.id === task.id)!;
    expect(afterS1.state).toBe("succeeded");
    expect(afterTask.status).toBe("ready");

    // Simulate host reboot: tmux server vanishes while session is running.
    const s2 = await tab.client.request("POST /sessions", {
      requestId: "s-reboot",
      projectId: project.id,
      roleId: role.id,
      profileId: "fixture",
    });
    const id2 = parseRuntimeIdentity(s2.runtimeIdentity)!;
    await stopService();
    execFileSync(
      "tmux",
      ["-u", "-f", "/dev/null", "-S", join(socketDir, id2.socketName), "kill-server"],
      { stdio: "ignore" },
    );
    await startService();

    const tab2 = await paired();
    const snap2 = await tab2.client.request("GET /snapshot", {});
    const afterReboot = snap2.sessions.find((s) => s.id === s2.id)!;
    expect(afterReboot.state).toBe("interrupted");
    await expect(
      tab2.client.request("POST /sessions/{id}/attach", {
        requestId: "att-reboot",
        id: afterReboot.id,
        revision: afterReboot.revision,
        mode: "writer",
      }),
    ).rejects.toMatchObject({ status: 409, code: "stale_state" });
  }, 15_000);
});
