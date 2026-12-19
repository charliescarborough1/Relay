import fs from "node:fs";
import { request as rawRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { httpTransport } from "@relay/client";
import {
  createAuth,
  requireTrust,
} from "../../../apps/server/src/auth/index.ts";
import { createLocalServer } from "../../../apps/server/src/bootstrap/local.ts";
import { openStore } from "../../../apps/server/src/store/index.ts";

let tempDir: string;
let dbPath: string;

beforeEach(() => {
  tempDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "relay-sec-int-")),
  );
  dbPath = path.join(tempDir, "relay.sqlite");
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
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            body: text,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

test("qa: pairing codes enforce single-use, expiry, and guess lockout", () => {
  let now = 1_000_000;
  const auth = createAuth({
    now: () => now,
    codeMs: 5_000,
    sessionMs: 60_000,
    attempts: 3,
  });

  const code = auth.issueCode();
  expect(auth.claim("WRONG-0001")).toBeNull();
  expect(auth.claim("WRONG-0002")).toBeNull();
  expect(auth.claim("WRONG-0003")).toBeNull();
  // Locked out after 3 failed attempts, even with the right code
  expect(auth.claim(code)).toBeNull();

  const secondCode = auth.issueCode();
  now += 6_000;
  expect(auth.claim(secondCode)).toBeNull();

  const thirdCode = auth.issueCode();
  const session = auth.claim(thirdCode.toLowerCase());
  expect(session).not.toBeNull();
  // Single-use: second claim fails
  expect(auth.claim(thirdCode)).toBeNull();
});

test("qa: HTTP boundary rejects unauthenticated reads, missing CSRF, foreign Origin/Host, cross-site fetch, and path injection", async () => {
  const { app, issueCode } = await createLocalServer(dbPath);
  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const host = new URL(base).host;

    // Health is open; snapshot requires auth
    const health = await rawHttp(base, "/api/v1/health", { host });
    expect(health.status).toBe(200);
    expect(health.headers["cache-control"]).toBe("no-store");
    expect(health.headers["x-content-type-options"]).toBe("nosniff");

    const unauth = await rawHttp(base, "/api/v1/snapshot", { host });
    expect(unauth.status).toBe(401);

    // Pair with dummy code
    const pairRes = await rawHttp(
      base,
      "/api/v1/auth/session",
      {
        host,
        origin: base,
        "content-type": "application/json",
      },
      "POST",
      JSON.stringify({ code: issueCode() }),
    );
    expect(pairRes.status).toBe(200);
    const setCookie = String(pairRes.headers["set-cookie"]?.[0] ?? "");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const cookie = setCookie.split(";")[0]!;
    const { csrfToken } = JSON.parse(pairRes.body) as { csrfToken: string };

    // Unknown Host rejected
    const badHost = await rawHttp(base, "/api/v1/snapshot", {
      host: "evil.example:80",
      cookie,
    });
    expect(badHost.status).toBe(403);

    // Cross-site Sec-Fetch-Site rejected
    const crossSite = await rawHttp(base, "/api/v1/snapshot", {
      host,
      cookie,
      "sec-fetch-site": "cross-site",
    });
    expect(crossSite.status).toBe(403);

    // Mutation without CSRF token rejected
    const noCsrf = await rawHttp(
      base,
      "/api/v1/projects",
      {
        host,
        origin: base,
        cookie,
        "content-type": "application/json",
      },
      "POST",
      JSON.stringify({
        requestId: "r-no-csrf",
        name: "Blocked",
        source: {
          kind: "folder",
          canonicalFolder: "/synthetic/blocked",
          repoIdentity: null,
          available: true,
        },
      }),
    );
    expect(noCsrf.status).toBe(403);

    // Mutation with foreign Origin rejected
    const badOrigin = await rawHttp(
      base,
      "/api/v1/projects",
      {
        host,
        origin: "http://evil.example",
        cookie,
        "x-relay-csrf": csrfToken,
        "content-type": "application/json",
      },
      "POST",
      "{}",
    );
    expect(badOrigin.status).toBe(403);

    // Create valid project, then attempt path-field injection in PATCH body
    const created = await rawHttp(
      base,
      "/api/v1/projects",
      {
        host,
        origin: base,
        cookie,
        "x-relay-csrf": csrfToken,
        "content-type": "application/json",
      },
      "POST",
      JSON.stringify({
        requestId: "r-ok-1",
        name: "Boundary Project",
        source: {
          kind: "folder",
          canonicalFolder: tempDir,
          repoIdentity: null,
          available: true,
        },
      }),
    );
    expect(created.status).toBe(200);
    const project = JSON.parse(created.body) as { id: string };

    const injected = await rawHttp(
      base,
      `/api/v1/projects/${project.id}`,
      {
        host,
        origin: base,
        cookie,
        "x-relay-csrf": csrfToken,
        "content-type": "application/json",
      },
      "PATCH",
      JSON.stringify({
        id: "different-id",
        requestId: "r-inject",
        revision: 0,
        changes: { name: "Hijacked" },
      }),
    );
    expect(injected.status).toBe(400);

    // Terminal session routes (enabled in G2) reject unauthenticated calls and unknown profiles
    const unauthTerm = await rawHttp(
      base,
      "/api/v1/sessions",
      {
        host,
        origin: base,
        "content-type": "application/json",
      },
      "POST",
      JSON.stringify({
        requestId: "r-term-unauth",
        projectId: project.id,
        roleId: "r1",
        profileId: "fixture",
      }),
    );
    expect(unauthTerm.status).toBe(401);

    const termRoute = await rawHttp(
      base,
      "/api/v1/sessions",
      {
        host,
        origin: base,
        cookie,
        "x-relay-csrf": csrfToken,
        "content-type": "application/json",
      },
      "POST",
      JSON.stringify({
        requestId: "r-term",
        projectId: project.id,
        roleId: "r1",
        profileId: "p1",
      }),
    );
    expect(termRoute.status).toBe(400);

    // Revoking session invalidates subsequent reads
    const client = httpTransport({
      baseUrl: base,
      fetch: async (u, init) =>
        fetch(u, {
          ...init,
          headers: { origin: base, cookie, ...(init?.headers as object) },
        }),
    });
    expect(await client.request("GET /projects", {})).toHaveLength(1);
    const logout = await rawHttp(
      base,
      "/api/v1/auth/session",
      { host, origin: base, cookie, "x-relay-csrf": csrfToken },
      "DELETE",
    );
    expect(logout.status).toBe(200);
    await expect(client.request("GET /projects", {})).rejects.toMatchObject({
      code: "unauthenticated",
    });
  } finally {
    await app.close();
  }
});

test("qa: project trust boundaries block read/isolated/remote access on metadata-only projects", () => {
  const store = openStore(dbPath);
  try {
    const project = store.request("you", "POST /projects", {
      requestId: "req-trust-1",
      name: "Metadata Only",
      source: {
        kind: "folder",
        canonicalFolder: "/synthetic/trust",
        repoIdentity: null,
        available: true,
      },
    });
    expect(project.trust).toBe("metadata");
    expect(project.remoteAllowed).toBe(false);

    expect(() => requireTrust(store, project.id, "read")).toThrow(
      "Project trust must be at least read",
    );
    expect(() => requireTrust(store, project.id, "isolated")).toThrow(
      "Project trust must be at least isolated",
    );
    expect(() =>
      requireTrust(store, project.id, "metadata", { remote: true }),
    ).toThrow("Remote providers are disabled for this project");

    store.request("you", "PATCH /projects/{id}", {
      requestId: "req-trust-2",
      id: project.id,
      revision: 0,
      changes: { trust: "isolated", remoteAllowed: true },
    });

    expect(
      requireTrust(store, project.id, "isolated", { remote: true }).id,
    ).toBe(project.id);
  } finally {
    store.close();
  }
});
