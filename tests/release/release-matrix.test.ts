import fs from "node:fs";
import { request as rawRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { httpTransport } from "@relay/client";
import { fixtures, type Event } from "@relay/contracts";
import { requireTrust } from "../../apps/server/src/auth/index.ts";
import { createLocalServer } from "../../apps/server/src/bootstrap/local.ts";
import { migrations } from "../../apps/server/src/bootstrap/registry.ts";
import { openStore } from "../../apps/server/src/store/index.ts";
import {
  PLAN_VIEWPORTS,
  checkNoHorizontalOverflow,
  launchOfflineChrome,
  openIsolatedPage,
} from "../e2e/harness/browser.ts";
import { createDeterministicTerminalHub } from "../integration/pty/terminal-fixture.ts";

let tempDir: string;

beforeEach(() => {
  tempDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "relay-release-")),
  );
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function rawHttp(
  baseUrl: string,
  reqPath: string,
  headers: Record<string, string> = {},
  method = "GET",
  body?: string,
) {
  return new Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }>((resolve, reject) => {
    const url = new URL(baseUrl);
    const req = rawRequest(
      { host: url.hostname, port: url.port, path: reqPath, method, headers },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode!, headers: res.headers, body: text }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function createCookieBrowser(baseUrl: string) {
  let cookie = "";
  const customFetch: typeof fetch = async (url, init) => {
    const res = await fetch(url, {
      ...init,
      headers: {
        origin: baseUrl,
        cookie,
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return res;
  };
  class Socket extends WebSocket {
    constructor(url: string | URL) {
      super(url, { headers: { origin: baseUrl, cookie } } as never);
    }
  }
  return httpTransport({ baseUrl, fetch: customFetch, WebSocket: Socket, retryMs: 10 });
}

test("release[security]: local-only mode, origin/host/CSRF rejection, cross-project boundaries, and fail-closed decisions", async () => {
  const dbPath = path.join(tempDir, "sec.sqlite");
  const { app, issueCode } = await createLocalServer(dbPath);
  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const host = new URL(base).host;

    const pairRes = await rawHttp(
      base,
      "/api/v1/auth/session",
      { host, origin: base, "content-type": "application/json" },
      "POST",
      JSON.stringify({ code: issueCode() }),
    );
    expect(pairRes.status).toBe(200);
    const cookie = String(pairRes.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    const { csrfToken } = JSON.parse(pairRes.body) as { csrfToken: string };

    // Unauthorized Host, Origin, and missing CSRF fail closed (403)
    expect(
      (await rawHttp(base, "/api/v1/snapshot", { host: "evil.test:80", cookie }))
        .status,
    ).toBe(403);
    expect(
      (
        await rawHttp(
          base,
          "/api/v1/projects",
          {
            host,
            origin: "http://evil.test",
            cookie,
            "x-relay-csrf": csrfToken,
            "content-type": "application/json",
          },
          "POST",
          "{}",
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await rawHttp(
          base,
          "/api/v1/projects",
          { host, origin: base, cookie, "content-type": "application/json" },
          "POST",
          "{}",
        )
      ).status,
    ).toBe(403);

    const p1Dir = path.join(tempDir, "sec-p1");
    fs.mkdirSync(p1Dir, { recursive: true });
    const client = createCookieBrowser(base);
    await client.pair(issueCode());
    const p1 = await client.request("POST /projects", {
      requestId: "sec-p1",
      name: "Project One",
      source: {
        kind: "folder",
        canonicalFolder: p1Dir,
        repoIdentity: null,
        available: true,
      },
    });
    expect(p1.remoteAllowed).toBe(false);
    expect(p1.trust).toBe("metadata");

    // Unknown decision fails closed
    await expect(
      client.request("POST /decisions/{id}/resolve", {
        requestId: "sec-dec-missing",
        id: "dec-unknown",
        revision: 0,
        attemptId: "att-unknown",
        actionDigest: "sha256:unknown",
        response: "grant",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  } finally {
    await app.close();
  }

  // Cross-project & local-only boundary check on Store
  const store = openStore(dbPath, { migrations });
  try {
    const snap = store.snapshot();
    const p1 = snap.projects[0]!;
    expect(() =>
      requireTrust(store, p1.id, "metadata", { remote: true }),
    ).toThrow("Remote providers are disabled");

    const p2Dir = path.join(tempDir, "sec-p2");
    fs.mkdirSync(p2Dir, { recursive: true });
    const p2 = store.request("you", "POST /projects", {
      requestId: "sec-p2",
      name: "Project Two",
      source: {
        kind: "folder",
        canonicalFolder: p2Dir,
        repoIdentity: null,
        available: true,
      },
    });
    const r2 = store.request("you", "POST /projects/{id}/roles", {
      requestId: "sec-r2",
      id: p2.id,
      role: {
        name: "Engineer",
        provider: "fake",
        model: "test",
        instructions: "",
        capabilities: {
          approval: false,
          interrupt: false,
          resume: false,
          steer: false,
          usage: false,
          interactive: false,
        },
        policy: [],
        limits: { seconds: 60, turns: 1 },
        execution: "managed",
      },
    });

    // Cross-project role routing in draft is rejected
    expect(() =>
      store.saveDraft("you", {
        requestId: "sec-cross-draft",
        projectId: p1.id,
        revision: 0,
        body: "Cross-project attempt",
        route: r2.id,
      }),
    ).toThrow("Role belongs to another project");
  } finally {
    store.close();
  }
});

test("release[recovery]: idempotency, stale sessions, cursor replay, and restart with zero duplicate launches", async () => {
  const dbPath = path.join(tempDir, "rec.sqlite");
  let projectId: string;
  let taskId: string;

  const s1 = await createLocalServer(dbPath);
  try {
    const base1 = await s1.app.listen({ host: "127.0.0.1", port: 0 });
    const c1 = createCookieBrowser(base1);
    await c1.pair(s1.issueCode());

    const recDir = path.join(tempDir, "rec-proj");
    fs.mkdirSync(recDir, { recursive: true });
    const projPayload = {
      requestId: "rec-dup-proj",
      name: "Restart Project",
      source: {
        kind: "folder" as const,
        canonicalFolder: recDir,
        repoIdentity: null,
        available: true,
      },
    };
    const pA = await c1.request("POST /projects", projPayload);
    const pB = await c1.request("POST /projects", projPayload);
    expect(pB).toEqual(pA);
    projectId = pA.id;

    const role = await c1.request("POST /projects/{id}/roles", {
      requestId: "rec-role",
      id: projectId,
      role: {
        name: "Engineer",
        provider: "fake",
        model: "test",
        instructions: "",
        capabilities: {
          approval: true,
          interrupt: true,
          resume: false,
          steer: false,
          usage: false,
          interactive: false,
        },
        policy: [],
        limits: { seconds: 60, turns: 1 },
        execution: "managed",
      },
    });
    const task = await c1.request("POST /projects/{id}/tasks", {
      requestId: "rec-task",
      id: projectId,
      execution: "managed",
      status: "ready",
      task: {
        id: "rec-task-1",
        owner: role.id,
        title: "Persist across restart",
        criteria: ["Verify recovery"],
        predecessors: [],
        scope: ["src"],
        outputs: ["diff"],
      },
    });
    taskId = task.id;
  } finally {
    await s1.app.close();
  }

  const s2 = await createLocalServer(dbPath);
  try {
    const base2 = await s2.app.listen({ host: "127.0.0.1", port: 0 });
    const c2 = createCookieBrowser(base2);

    // Stale/unpaired session rejected
    await expect(c2.request("GET /snapshot", {})).rejects.toMatchObject({
      code: "unauthenticated",
    });

    await c2.pair(s2.issueCode());
    const snap = await c2.request("GET /snapshot", {});
    expect(snap.projects.map((p) => p.id)).toEqual([projectId]);
    expect(snap.tasks.map((t) => t.id)).toEqual([taskId]);
    expect(snap.runs).toEqual([]);

    const replayed: Event[] = [];
    const stop = c2.subscribe(0, (ev) => replayed.push(ev));
    for (let i = 0; i < 100 && replayed.length < snap.cursor; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    stop();
    expect(replayed.map((e) => e.seq)).toEqual([1, 2, 3]);
  } finally {
    await s2.app.close();
  }
});

test("release[load]: 100 fixture projects warm overview < 1000ms and bounded terminal backlog", async () => {
  const dbPath = path.join(tempDir, "load100.sqlite");
  const seed = fixtures(100);
  const store = openStore(dbPath, { migrations });
  for (let i = 0; i < seed.projects.length; i++) {
    const p = seed.projects[i]!;
    store.request("you", "POST /projects", {
      requestId: `load-p-${i}`,
      name: p.name,
      source: p.source,
    });
  }
  store.close();

  const { app, issueCode } = await createLocalServer(dbPath);
  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = createCookieBrowser(base);
    await client.pair(issueCode());

    // Warm request
    const t0 = performance.now();
    const snap = await client.request("GET /snapshot", {});
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    console.log(`[release-load] 100-project warm GET /snapshot: ${elapsedMs} ms`);
    expect(snap.projects).toHaveLength(100);
    expect(elapsedMs).toBeLessThan(1000);
  } finally {
    await app.close();
  }

  // Long terminal output stays bounded
  const hub = createDeterministicTerminalHub({ maxBacklogBytes: 4096 });
  const s = hub.openSession({
    projectId: "p0",
    roleId: "role-p0",
    runtimeIdentity: "tmux:load-test:%0",
  });
  const chunk = new TextEncoder().encode("0123456789abcdef".repeat(32) + "\n");
  for (let i = 0; i < 40; i++) {
    hub.emitBytes(s.id, chunk);
  }
  const rec = hub.sessions.get(s.id)!;
  expect(rec.backlogBytes).toBeLessThanOrEqual(4096);
  expect(rec.droppedBytes).toBeGreaterThan(0);
});

test(
  "release[usability]: Chrome built UI demo renders Work, Team, Activity, Inbox, All projects, and Terminals at 390x844 and 1440x900 without overflow",
  async () => {
    const dbPath = path.join(tempDir, "ui.sqlite");
    const { app } = await createLocalServer(dbPath);
    let browser: Awaited<ReturnType<typeof launchOfflineChrome>> | undefined;
    try {
      const base = await app.listen({ host: "127.0.0.1", port: 0 });
      browser = await launchOfflineChrome();

      for (const viewport of [PLAN_VIEWPORTS[0]!, PLAN_VIEWPORTS[1]!]) {
        const page = await openIsolatedPage(browser, viewport, [base]);
        try {
          await page.goto(`${base}/?demo=1`);
          await page
            .getByRole("heading", { name: "Inventory App" })
            .waitFor({ timeout: 8000 });
          expect(await checkNoHorizontalOverflow(page)).toMatchObject({
            ok: true,
          });

          for (const tabName of ["Team", "Activity", "Terminals", "Work"]) {
            await page
              .getByRole("tab", { name: new RegExp(`^${tabName}\\b`) })
              .click();
            expect(await checkNoHorizontalOverflow(page)).toMatchObject({
              ok: true,
            });
          }

          if (viewport.width <= 760) {
            await page.getByLabel("Toggle sidebar").click();
          }
          await page.getByRole("button", { name: /Inbox/ }).click();
          expect(await checkNoHorizontalOverflow(page)).toMatchObject({
            ok: true,
          });

          if (viewport.width <= 760) {
            await page.getByLabel("Toggle sidebar").click();
          }
          await page.getByRole("button", { name: "All projects" }).click();
          await page
            .getByRole("heading", { name: "All projects" })
            .waitFor({ timeout: 5000 });
          expect(await checkNoHorizontalOverflow(page)).toMatchObject({
            ok: true,
          });
        } finally {
          await page.context().close();
        }
      }
    } finally {
      await browser?.close();
      await app.close();
    }
  },
  45_000,
);

test("release[backup]: SQLite snapshot and restore into fresh dir preserves notes, dependencies, and artifact hashes with zero live jobs", () => {
  const sourceDb = path.join(tempDir, "source.sqlite");
  const backupDb = path.join(tempDir, "backup.sqlite");
  const restoredDir = path.join(tempDir, "restored-profile");
  const restoredDb = path.join(restoredDir, "relay.sqlite");
  fs.mkdirSync(restoredDir, { recursive: true });

  const store1 = openStore(sourceDb, { migrations });
  const proj = store1.request("you", "POST /projects", {
    requestId: "bk-p1",
    name: "Backup App",
    source: {
      kind: "folder",
      canonicalFolder: "/synthetic/backup-app",
      repoIdentity: null,
      available: true,
    },
  });
  store1.request("you", "PATCH /projects/{id}", {
    requestId: "bk-note",
    id: proj.id,
    revision: 0,
    changes: { manualNote: "Resume from checkpoint 7" },
  });
  const role = store1.request("you", "POST /projects/{id}/roles", {
    requestId: "bk-r1",
    id: proj.id,
    role: {
      name: "Engineer",
      provider: "fake",
      model: "test",
      instructions: "",
      capabilities: {
        approval: false,
        interrupt: false,
        resume: false,
        steer: false,
        usage: false,
        interactive: false,
      },
      policy: [],
      limits: { seconds: 60, turns: 1 },
      execution: "managed",
    },
  });
  const t1 = store1.request("you", "POST /projects/{id}/tasks", {
    requestId: "bk-t1",
    id: proj.id,
    execution: "managed",
    status: "ready",
    task: {
      id: "bk-step-1",
      owner: role.id,
      title: "Step 1",
      criteria: ["Done"],
      predecessors: [],
      scope: ["src"],
      outputs: ["diff"],
    },
  });
  store1.request("you", "POST /projects/{id}/tasks", {
    requestId: "bk-t2",
    id: proj.id,
    execution: "managed",
    status: "blocked",
    task: {
      id: "bk-step-2",
      owner: role.id,
      title: "Step 2",
      criteria: ["Depends on Step 1"],
      predecessors: [t1.id],
      scope: ["src"],
      outputs: ["review"],
    },
  });
  store1.mutate("you", "seed_artifact", { requestId: "bk-art" }, (db) => {
    db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?)").run(
      "run-bk-1",
      t1.id,
      0,
      JSON.stringify({
        id: "run-bk-1",
        revision: 0,
        taskId: t1.id,
        execution: "managed",
        state: "succeeded",
        attemptIds: ["att-bk-1"],
        createdAt: "2026-12-14T00:00:00Z",
      }),
    );
    db.prepare("INSERT INTO attempts VALUES (?, ?, ?, ?, ?)").run(
      "att-bk-1",
      "run-bk-1",
      t1.id,
      0,
      JSON.stringify({
        id: "att-bk-1",
        revision: 0,
        runId: "run-bk-1",
        taskId: t1.id,
        execution: "managed",
        roleVersion: { ...role, versionId: `${role.id}-v1` },
        providerHandle: "fake-1",
        state: "succeeded",
        lease: null,
        heartbeat: null,
        workspaceId: null,
        usage: { tokens: 10, cost: 0 },
        startedAt: "2026-12-14T00:00:00Z",
        endedAt: "2026-12-14T00:00:05Z",
        outcome: "ok",
        retryOf: null,
      }),
    );
    db.prepare("INSERT INTO workspaces VALUES (?, ?, ?, ?)").run(
      "ws-bk-1",
      proj.id,
      0,
      JSON.stringify({
        id: "ws-bk-1",
        revision: 0,
        projectId: proj.id,
        baseCommit: "abc123",
        branch: "main",
        path: "/synthetic/ws-bk-1",
        writerLease: null,
      }),
    );
    db.prepare("INSERT INTO artifacts VALUES (?, ?, ?, ?)").run(
      "art-bk-1",
      "ws-bk-1",
      "att-bk-1",
      JSON.stringify({
        id: "art-bk-1",
        workspaceId: "ws-bk-1",
        attemptId: "att-bk-1",
        kind: "diff",
        contentHash: "sha256:expected-artifact-hash",
        result: "diff --git a/a b/a",
        retainUntil: null,
      }),
    );
    return true;
  });
  store1.close();

  // Consistent SQLite snapshot via VACUUM INTO, then restore into fresh profile dir
  const raw = new DatabaseSync(sourceDb);
  raw.exec(`VACUUM INTO '${backupDb.replace(/'/g, "''")}'`);
  raw.close();
  fs.copyFileSync(backupDb, restoredDb);

  const restored = openStore(restoredDb, { migrations });
  try {
    const snap = restored.snapshot();
    expect(snap.projects[0]?.manualNote).toBe("Resume from checkpoint 7");
    expect(
      snap.tasks.find((t) => t.id === "bk-step-2")?.predecessors,
    ).toEqual(["bk-step-1"]);
    expect(snap.artifacts[0]?.contentHash).toBe("sha256:expected-artifact-hash");
    expect(snap.sessions).toEqual([]);
    expect(
      snap.runs.filter((r) => ["queued", "starting", "running"].includes(r.state)),
    ).toEqual([]);
  } finally {
    restored.close();
  }
});
