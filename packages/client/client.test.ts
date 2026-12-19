import { test, expect } from "vitest";
import { fixtures, session } from "@relay/contracts";
import { fakeTransport } from "@relay/client";
test("ui: empty and populated profiles stay separate", async () => {
  const empty = fakeTransport(fixtures(0));
  expect(await empty.request("GET /projects", {})).toEqual([]);
  const client = fakeTransport(fixtures());
  const first = await client.request("GET /snapshot", {});
  first.projects.pop();
  expect(await client.request("GET /projects", {})).toHaveLength(1);
});
test("data: isolated seeds default to metadata only", () => {
  const one = fixtures(100);
  expect(one.projects).toHaveLength(100);
  expect(one.projects[0]).toMatchObject({
    trust: "metadata",
    remoteAllowed: false,
  });
  one.projects[0]!.name = "changed";
  expect(fixtures().projects[0]!.name).toBe("Fixture 1");
});
test("runtime: no live sessions or implicit launch", async () => {
  const seed = fixtures();
  expect(seed.sessions).toHaveLength(0);
  const client = fakeTransport(seed);
  await expect(
    client.request("POST /sessions", {
      requestId: "x",
      projectId: seed.projects[0]!.id,
      roleId: "a",
      profileId: "b",
    }),
  ).rejects.toMatchObject({ code: "unsupported" });
  expect(session.safeParse({}).success).toBe(false);
});
test("qa: replay, duplicate suppression, disconnect and gap", () => {
  const client = fakeTransport(fixtures());
  const e = {
    v: 1,
    type: "project.changed",
    seq: 1,
    projectId: "p0",
    at: "2026-12-14T00:00:00Z",
    data: { summary: "Relinked" },
  };
  client.publish(e);
  const seen: number[] = [];
  const stop = client.subscribe(0, (item) => seen.push(item.seq));
  client.publish(e);
  expect(() => client.publish({ ...e, seq: 3 })).toThrow("Missing event");
  client.publish({ ...e, seq: 2 });
  stop();
  client.publish({ ...e, seq: 3 });
  expect(seen).toEqual([1, 2]);
});
