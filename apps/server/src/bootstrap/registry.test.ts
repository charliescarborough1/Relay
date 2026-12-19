import { test, expect } from "vitest";
import { ordered } from "./registry.ts";
test("migration order rejects collisions and gaps", () => {
  const a = { version: 1, up: () => {} },
    b = { ...a, version: 2 };
  expect(ordered([b, a])).toEqual([a, b]);
  expect(() => ordered([b])).toThrow();
  expect(() => ordered([a, a])).toThrow();
});

import { migrations } from "./registry.ts";
import { openStore } from "../store/index.ts";
import { routes } from "@relay/contracts";
test("registered migrations support summaries and personal drafts", async () => {
  const store = openStore(":memory:", { migrations });
  try {
    const client = store.transport("you");
    const { id } = await client.request("POST /projects", {
      requestId: "create",
      name: "Example",
      source: {
        kind: "folder",
        canonicalFolder: "/synthetic/test",
        repoIdentity: null,
        available: false,
      },
    });
    const draft = await client.request("PUT /projects/{id}/draft", {
      id,
      revision: 0,
      requestId: "save",
      body: "note",
      route: "you",
    });
    expect(await client.request("GET /projects/{id}/draft", { id })).toEqual(
      draft,
    );
    expect(
      routes["GET /summaries"].output.parse(
        await client.request("GET /summaries", {}),
      ),
    ).toMatchObject([{ projectId: id, status: "no_tasks" }]);
  } finally {
    store.close();
  }
});
