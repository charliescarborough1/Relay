import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createAuth, type Auth } from "../auth/index.ts";
import { openStore, type Store } from "../store/index.ts";
import { TerminalManager } from "./manager.ts";
import type { RuntimeIdentity, TmuxDriver } from "./tmux.ts";

describe("runtime: terminal session folder move and cwd tracking", () => {
  let root: string;
  let folderA: string;
  let folderB: string;
  let subFolder: string;
  let store: Store;
  let auth: Auth;
  let manager: TerminalManager;
  let startedCalls: Array<{ cwd: string; command: string; args: readonly string[] }>;
  let killedIdentities: RuntimeIdentity[];
  let nextPaneNum: number;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "relay-move-test-")));
    folderA = join(root, "project-a");
    folderB = join(root, "project-b");
    subFolder = join(folderA, "phase-2");
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });
    mkdirSync(subFolder, { recursive: true });

    store = openStore(":memory:");
    auth = createAuth();
    startedCalls = [];
    killedIdentities = [];
    nextPaneNum = 1;

    const fakeTmux: TmuxDriver = {
      startSession(opts) {
        startedCalls.push({ cwd: opts.cwd, command: opts.command, args: opts.args });
        const n = nextPaneNum++;
        return {
          socketName: opts.socketName,
          tmuxSessionId: `$${n}`,
          paneId: `%${n}`,
          panePid: 1000 + n,
        };
      },
      inspectSession(_dir, identity) {
        return {
          status: "alive",
          paneId: identity.paneId,
          panePid: identity.panePid,
        };
      },
      attachClient() {
        throw new Error("attach not used in unit test");
      },
      killSession(_dir, identity) {
        killedIdentities.push(identity);
      },
    };

    manager = new TerminalManager({
      store,
      auth,
      socketDir: join(root, "sock"),
      tmux: fakeTmux,
    });

    const project = store.request("tester", "POST /projects", {
      requestId: "proj-1",
      name: "Alpha",
      source: {
        kind: "folder",
        canonicalFolder: folderA,
        repoIdentity: null,
        available: true,
      },
    });
    store.request("tester", "PATCH /projects/{id}", {
      requestId: "proj-trust",
      id: project.id,
      revision: project.revision,
      changes: { trust: "read" },
    });
    store.request("tester", "POST /projects/{id}/roles", {
      requestId: "role-1",
      id: project.id,
      role: {
        name: "Agy Builder",
        provider: "fixture",
        model: "default",
        instructions: "Build features",
        capabilities: {
          approval: false,
          interrupt: true,
          resume: false,
          steer: false,
          usage: false,
          interactive: true,
        },
        policy: [],
        limits: { seconds: 600, turns: 20 },
        execution: "interactive",
      },
    });
  });

  afterEach(() => {
    manager.dispose();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("createSession persists cwd and accepts explicit cwd override", async () => {
    const snap = store.snapshot();
    const project = snap.projects[0]!;
    const role = snap.roles[0]!;

    const s1 = await manager.createSession("tester", {
      requestId: "sess-1",
      projectId: project.id,
      roleId: role.id,
      profileId: "fixture",
    });
    expect(s1.cwd).toBe(folderA);
    expect(startedCalls[0]?.cwd).toBe(folderA);

    const s2 = await manager.createSession("tester", {
      requestId: "sess-2",
      projectId: project.id,
      roleId: role.id,
      profileId: "fixture",
      cwd: subFolder,
    });
    expect(s2.cwd).toBe(subFolder);
    expect(startedCalls[1]?.cwd).toBe(subFolder);
  });

  test("moveSession cleanly stops old session and launches replacement in new folder", async () => {
    const snap = store.snapshot();
    const project = snap.projects[0]!;
    const role = snap.roles[0]!;

    const original = await manager.createSession("tester", {
      requestId: "sess-orig",
      projectId: project.id,
      roleId: role.id,
      profileId: "fixture",
    });
    expect(original.cwd).toBe(folderA);

    const moved = await manager.moveSession("tester", {
      requestId: "sess-move",
      id: original.id,
      revision: original.revision,
      cwd: folderB,
      profileId: "fixture",
    });

    expect(moved.id).not.toBe(original.id);
    expect(moved.cwd).toBe(folderB);
    expect(moved.state).toBe("running");
    expect(startedCalls[1]?.cwd).toBe(folderB);
    expect(killedIdentities).toHaveLength(1);

    const afterSnap = store.snapshot();
    const oldAfter = afterSnap.sessions.find((s) => s.id === original.id);
    expect(oldAfter?.state).toBe("cancelled");
  });

  test("moveSession rejects missing folders and stale revisions", async () => {
    const snap = store.snapshot();
    const project = snap.projects[0]!;
    const role = snap.roles[0]!;

    const original = await manager.createSession("tester", {
      requestId: "sess-orig",
      projectId: project.id,
      roleId: role.id,
      profileId: "fixture",
    });

    await expect(
      manager.moveSession("tester", {
        requestId: "sess-bad-dir",
        id: original.id,
        revision: original.revision,
        cwd: join(root, "does-not-exist"),
        profileId: "fixture",
      }),
    ).rejects.toThrow(/does not exist or is inaccessible/i);

    await expect(
      manager.moveSession("tester", {
        requestId: "sess-stale",
        id: original.id,
        revision: original.revision + 5,
        cwd: folderB,
        profileId: "fixture",
      }),
    ).rejects.toThrow(/stale/i);
  });
});
