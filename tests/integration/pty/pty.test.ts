import { expect, test } from "vitest";
import { createDeterministicTerminalHub } from "./terminal-fixture.ts";

test("pty: prevents duplicate sessions and rejects stop on runtimeIdentity mismatch", () => {
  const hub = createDeterministicTerminalHub();
  const s1 = hub.openSession({
    projectId: "proj-a",
    roleId: "role-eng",
    runtimeIdentity: "tmux:relay-1:%0",
  });

  expect(() =>
    hub.openSession({
      projectId: "proj-a",
      roleId: "role-eng",
      runtimeIdentity: "tmux:relay-1:%0",
    }),
  ).toThrow("Duplicate session");

  expect(() =>
    hub.openSession({
      projectId: "proj-b",
      roleId: "role-eng",
      runtimeIdentity: "tmux:relay-1:%0",
    }),
  ).toThrow("Duplicate runtimeIdentity");

  // Identity mismatch refuses stop and leaves session running
  expect(() => hub.stop(s1.id, "tmux:relay-other:%9")).toThrow(
    "Runtime identity mismatch",
  );
  expect(hub.sessions.get(s1.id)?.session.state).toBe("running");

  const stopped = hub.stop(s1.id, "tmux:relay-1:%0");
  expect(stopped.state).toBe("cancelled");
});

test("pty: reassembles split UTF-8 sequences and bounds large stream backlogs", () => {
  const hub = createDeterministicTerminalHub({ maxBacklogBytes: 64 });
  const s = hub.openSession({
    projectId: "proj-a",
    roleId: "role-eng",
    runtimeIdentity: "tmux:relay-utf8:%0",
  });

  // "café 雪 🚀" encoded and split mid-codepoint
  const full = new TextEncoder().encode("café 雪 🚀");
  hub.emitBytes(s.id, full.slice(0, 4));
  hub.emitBytes(s.id, full.slice(4, 7));
  hub.emitBytes(s.id, full.slice(7));

  const rec = hub.sessions.get(s.id)!;
  expect(rec.renderedText).toBe("café 雪 🚀");

  // Large stream: 200 bytes in 16-byte chunks -> backlog stays <= 64 bytes
  for (let i = 0; i < 20; i++) {
    hub.emitBytes(s.id, new TextEncoder().encode(`line-${String(i).padStart(3, "0")}\n`));
  }
  expect(rec.backlogBytes).toBeLessThanOrEqual(64);
  expect(rec.droppedBytes).toBeGreaterThan(0);
});

test("pty: rejects stale/expired/viewer input leases, isolates sessions, and handles resize/detach/exit", () => {
  let clock = 1_000_000;
  const hub = createDeterministicTerminalHub({
    leaseDurationMs: 5_000,
    now: () => clock,
  });

  const sA = hub.openSession({
    projectId: "proj-a",
    roleId: "role-eng",
    runtimeIdentity: "tmux:relay-a:%0",
  });
  const sB = hub.openSession({
    projectId: "proj-b",
    roleId: "role-eng",
    runtimeIdentity: "tmux:relay-b:%0",
  });

  const viewer = hub.attach(sA.id, "viewer");
  expect(() => hub.writeInput(sA.id, viewer.clientId, "ls\n")).toThrow(
    "Viewer client cannot write input",
  );

  const writer1 = hub.attach(sA.id, "writer");
  hub.writeInput(sA.id, writer1.clientId, "echo A\n");
  expect(hub.sessions.get(sA.id)?.inputLog).toEqual(["echo A\n"]);
  expect(hub.sessions.get(sB.id)?.inputLog).toEqual([]);

  // Cross-session write rejected (writer1 belongs to sA, not sB)
  expect(() => hub.writeInput(sB.id, writer1.clientId, "wrong\n")).toThrow(
    "Detached or unknown client",
  );

  // Superseding writer2 invalidates writer1's stale lease
  const writer2 = hub.attach(sA.id, "writer");
  expect(() => hub.writeInput(sA.id, writer1.clientId, "stale\n")).toThrow(
    "Viewer client cannot write input",
  );

  // Detaching writer2 leaves session running
  hub.detach(sA.id, writer2.clientId);
  expect(hub.sessions.get(sA.id)?.session.state).toBe("running");

  // Resize validation
  hub.resize(sA.id, 120, 40);
  expect(hub.sessions.get(sA.id)?.cols).toBe(120);
  expect(() => hub.resize(sA.id, 0, 24)).toThrow("Invalid resize dimensions");

  // Expired lease rejected
  const writer3 = hub.attach(sA.id, "writer");
  clock += 6_000;
  expect(() => hub.writeInput(sA.id, writer3.clientId, "late\n")).toThrow(
    "Writer lease expired",
  );

  // Process exit clears clients and transitions state
  const exited = hub.exitProcess(sA.id, 0);
  expect(exited.state).toBe("succeeded");
  expect(() => hub.attach(sA.id, "viewer")).toThrow(
    "Cannot attach to session in state succeeded",
  );
});
