import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { httpTransport } from "@relay/client";
import type { Event } from "@relay/contracts";
import {
  ordered,
  type Migration,
} from "../../../apps/server/src/bootstrap/migrations.ts";
import { createLocalServer } from "../../../apps/server/src/bootstrap/local.ts";
import { migrations } from "../../../apps/server/src/bootstrap/registry.ts";
import { openStore } from "../../../apps/server/src/store/index.ts";

let tempDir: string;
let dbPath: string;

beforeEach(() => {
  tempDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-int-")),
  );
  dbPath = path.join(tempDir, "relay.sqlite");
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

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
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0]!;
    return res;
  };
  class Socket extends WebSocket {
    constructor(url: string | URL) {
      super(url, { headers: { origin: baseUrl, cookie } } as never);
    }
  }
  return httpTransport({
    baseUrl,
    fetch: customFetch,
    WebSocket: Socket,
    retryMs: 10,
  });
}

test("qa: migrations reject non-consecutive versions and apply idempotently on reopen", () => {
  const bad: Migration[] = [
    { version: 1, up: () => {} },
    { version: 3, up: () => {} },
  ];
  expect(() => ordered(bad)).toThrow(
    "Expected unique consecutive migration versions",
  );

  let secondMigrationRuns = 0;
  const extended: Migration[] = [
    ...migrations,
    {
      version: migrations.length + 1,
      up(exec) {
        secondMigrationRuns += 1;
        exec("ALTER TABLE projects ADD COLUMN migrated_tag TEXT DEFAULT 'v2'");
      },
    },
  ];

  const first = openStore(dbPath, { migrations });
  const created = first.request("you", "POST /projects", {
    requestId: "req-m1",
    name: "Migrated Project",
    source: {
      kind: "folder",
      canonicalFolder: "/synthetic/mig",
      repoIdentity: null,
      available: true,
    },
  });
  first.close();

  const upgraded = openStore(dbPath, { migrations: extended });
  expect(secondMigrationRuns).toBe(1);
  expect(upgraded.snapshot().projects.map((p) => p.id)).toEqual([created.id]);
  upgraded.close();

  const reopened = openStore(dbPath, { migrations: extended });
  expect(secondMigrationRuns).toBe(1);
  expect(reopened.snapshot().projects[0]?.name).toBe("Migrated Project");
  reopened.close();
});

test("qa: duplicate submissions are idempotent, mismatched requestId and stale revisions fail", async () => {
  const { app, issueCode } = await createLocalServer(dbPath);
  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = createCookieBrowser(base);
    await client.pair(issueCode());

    const payload = {
      requestId: "req-dup-1",
      name: "Idempotent App",
      source: {
        kind: "folder" as const,
        canonicalFolder: tempDir,
        repoIdentity: null,
        available: true,
      },
    };
    const first = await client.request("POST /projects", payload);
    const second = await client.request("POST /projects", payload);
    expect(second).toEqual(first);

    const snap = await client.request("GET /snapshot", {});
    expect(snap.projects).toHaveLength(1);
    expect(snap.cursor).toBe(1);

    await expect(
      client.request("POST /projects", {
        ...payload,
        name: "Conflicting Name",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const updated = await client.request("PATCH /projects/{id}", {
      requestId: "req-patch-1",
      id: first.id,
      revision: 0,
      changes: { manualNote: "Updated note" },
    });
    expect(updated.revision).toBe(1);

    await expect(
      client.request("PATCH /projects/{id}", {
        requestId: "req-patch-stale",
        id: first.id,
        revision: 0,
        changes: { manualNote: "Stale overwrite" },
      }),
    ).rejects.toMatchObject({ code: "stale_state" });
  } finally {
    await app.close();
  }
});

test("qa: clean restart recovery preserves SQLite state, cursor, and WS event replay while resetting in-memory sessions", async () => {
  let projectId: string;
  let taskId: string;
  let cursorBeforeRestart: number;

  const firstRun = await createLocalServer(dbPath);
  try {
    const base1 = await firstRun.app.listen({ host: "127.0.0.1", port: 0 });
    const client1 = createCookieBrowser(base1);
    await client1.pair(firstRun.issueCode());

    const project = await client1.request("POST /projects", {
      requestId: "req-rec-p",
      name: "Recovery Project",
      source: {
        kind: "folder",
        canonicalFolder: tempDir,
        repoIdentity: null,
        available: true,
      },
    });
    projectId = project.id;

    const role = await client1.request("POST /projects/{id}/roles", {
      requestId: "req-rec-r",
      id: projectId,
      role: {
        name: "Engineer",
        provider: "fake",
        model: "test",
        instructions: "Verify recovery",
        capabilities: {
          approval: true,
          interrupt: true,
          resume: false,
          steer: false,
          usage: false,
          interactive: false,
        },
        policy: [],
        limits: { seconds: 60, turns: 2 },
        execution: "managed",
      },
    });

    const task = await client1.request("POST /projects/{id}/tasks", {
      requestId: "req-rec-t",
      id: projectId,
      execution: "managed",
      status: "ready",
      task: {
        id: "task-rec-1",
        owner: role.id,
        title: "Survive restart",
        criteria: ["State persists across server restart"],
        predecessors: [],
        scope: ["src"],
        outputs: ["summary"],
      },
    });
    taskId = task.id;
    cursorBeforeRestart = (await client1.request("GET /snapshot", {})).cursor;
    expect(cursorBeforeRestart).toBe(3);
  } finally {
    await firstRun.app.close();
  }

  // Reopen createLocalServer on the same temporary SQLite file
  const secondRun = await createLocalServer(dbPath);
  try {
    const base2 = await secondRun.app.listen({ host: "127.0.0.1", port: 0 });
    const client2 = createCookieBrowser(base2);

    // Unauthenticated before re-pairing (sessions are memory-only)
    await expect(client2.request("GET /snapshot", {})).rejects.toMatchObject({
      code: "unauthenticated",
    });

    await client2.pair(secondRun.issueCode());
    const recovered = await client2.request("GET /snapshot", {});
    expect(recovered.cursor).toBe(cursorBeforeRestart);
    expect(recovered.projects.map((p) => p.id)).toEqual([projectId]);
    expect(recovered.roles.map((role) => role.name)).toEqual(["Engineer"]);
    expect(recovered.tasks.map((t) => t.id)).toEqual([taskId]);

    // WS replay from cursor 0 delivers all persisted events in order
    const replayed: Event[] = [];
    const stop = client2.subscribe(0, (ev) => replayed.push(ev));
    for (let i = 0; i < 100 && replayed.length < cursorBeforeRestart; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    stop();
    expect(replayed.map((e) => e.seq)).toEqual([1, 2, 3]);
  } finally {
    await secondRun.app.close();
  }
});

test("qa: a crashed writer leaves only its committed project and event", () => {
  // The child owns the only connection and terminates inside the second transaction.
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    import { openStore } from "./apps/server/src/store/index.ts";
    const store=openStore(process.argv[1]);
    const project=store.request("you","POST /projects",{
      requestId:"committed",name:"Survives",source:{
        kind:"folder",canonicalFolder:"/synthetic/crash",repoIdentity:null,available:false
      }
    });
    store.mutate("you","interrupted",{requestId:"partial"},(db,emit)=>{
      db.prepare("UPDATE projects SET body=json_set(body,'$.manualNote','partial') WHERE id=?").run(project.id);
      emit("project.changed",project.id,"Partial edit");
      process.kill(process.pid,"SIGKILL");
    });
  `,
      dbPath,
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  expect(child.error).toBeUndefined();
  expect(child.signal, child.stderr).toBe("SIGKILL");
  const store = openStore(dbPath);
  try {
    const state = store.snapshot();
    expect(state.projects).toMatchObject([
      { name: "Survives", manualNote: "", revision: 0 },
    ]);
    expect(state.cursor).toBe(1);
    expect(store.eventsAfter(0).map((e) => e.seq)).toEqual([1]);
    const saved = store.request("you", "PATCH /projects/{id}", {
      id: state.projects[0]!.id,
      revision: 0,
      requestId: "partial",
      changes: { manualNote: "Recovered" },
    });
    expect(saved.manualNote).toBe("Recovered");
    expect(store.cursor()).toBe(2);
  } finally {
    store.close();
  }
}, 10000);
