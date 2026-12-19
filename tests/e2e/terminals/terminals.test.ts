import path from "node:path";
import { expect, test } from "vitest";
import { layout } from "@relay/contracts";
import { createDeterministicTerminalHub } from "../../integration/pty/terminal-fixture.ts";

test("terminals: layout contract allows 1, 2, or 4 panes and rejects invalid pane counts", () => {
  expect(
    layout.safeParse({
      projectId: "proj-a",
      revision: 0,
      panes: [{ kind: "session", targetId: "sess-1" }],
    }).success,
  ).toBe(true);

  expect(
    layout.safeParse({
      projectId: "proj-a",
      revision: 1,
      panes: [
        { kind: "session", targetId: "sess-1" },
        { kind: "activity", targetId: "run-1" },
      ],
    }).success,
  ).toBe(true);

  expect(
    layout.safeParse({
      projectId: "proj-a",
      revision: 2,
      panes: [
        { kind: "session", targetId: "sess-1" },
        { kind: "activity", targetId: "run-1" },
        { kind: "local", targetId: "ollama-1" },
        null,
      ],
    }).success,
  ).toBe(true);

  expect(
    layout.safeParse({
      projectId: "proj-a",
      revision: 3,
      panes: [
        { kind: "session", targetId: "sess-1" },
        { kind: "activity", targetId: "run-1" },
        null,
      ],
    }).success,
  ).toBe(false);
});

test("terminals: selecting an existing pane attaches without duplicating sessions or crossing projects", () => {
  const hub = createDeterministicTerminalHub();
  const sA = hub.openSession({
    projectId: "proj-a",
    roleId: "role-eng",
    runtimeIdentity: "tmux:proj-a:%0",
  });
  const sB = hub.openSession({
    projectId: "proj-b",
    roleId: "role-eng",
    runtimeIdentity: "tmux:proj-b:%0",
  });

  // Attaching to pane 1 (proj-a) and pane 2 (proj-b) does not spawn new sessions
  const clientA = hub.attach(sA.id, "writer");
  const clientB = hub.attach(sB.id, "writer");
  expect(hub.sessions.size).toBe(2);

  hub.writeInput(sA.id, clientA.clientId, "pwd\n");
  expect(hub.sessions.get(sA.id)?.inputLog).toEqual(["pwd\n"]);
  expect(hub.sessions.get(sB.id)?.inputLog).toEqual([]);

  // clientB cannot write to sA
  expect(() => hub.writeInput(sA.id, clientB.clientId, "oops\n")).toThrow();
});
