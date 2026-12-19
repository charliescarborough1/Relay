import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as rawRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { httpTransport } from "@relay/client";
import type { Event } from "@relay/contracts";
import { createAuth, requireTrust, type Auth } from "../auth/index.ts";
import { registry } from "../bootstrap/registry.ts";
import { createServer } from "../bootstrap/server.ts";
import { openStore, type Store } from "../store/index.ts";
import { createApi, type Handlers } from "./index.ts";

let dir: string, base: string, store: Store, auth: Auth, time: number;
let app: Awaited<ReturnType<typeof createServer>>;

async function start(handlers?: Handlers) {
  store = openStore(join(dir, "relay.db"));
  auth = createAuth({ now: () => time });
  registry.routes.http = createApi({
    store,
    auth,
    ...(handlers ? { handlers } : {}),
  });
  app = await createServer(join(dir, "web"));
  base = await app.listen({ host: "127.0.0.1", port: 0 });
}
async function stop() {
  await app.close();
  store.close();
}
beforeEach(async () => {
  time = Date.now();
  dir = mkdtempSync(join(tmpdir(), "relay-api-"));
  mkdirSync(join(dir, "web/assets"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<title>Relay</title>");
  await start();
});
afterEach(async () => {
  await stop();
  delete registry.routes.http;
  rmSync(dir, { recursive: true, force: true });
});

/** The parts of a browser the client relies on: a cookie jar and Origin. */
function browser() {
  const jar = { cookie: "" };
  const open = new Set<WebSocket>();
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
      open.add(this);
    }
  }
  const stops: string[] = [];
  const client = httpTransport({
    baseUrl: base,
    fetch: send,
    WebSocket: Socket,
    retryMs: 5,
    onStop: (reason) => stops.push(reason),
  });
  return { jar, open, client, stops, send };
}
async function paired() {
  const tab = browser();
  await tab.client.pair(auth.issueCode());
  return tab;
}
const newProject = (requestId: string, name = "Synthetic") => ({
  requestId,
  name,
  source: {
    kind: "folder" as const,
    canonicalFolder: "/synthetic/" + requestId,
    repoIdentity: null,
    available: true,
  },
});
const until = async (ready: () => boolean) => {
  for (let i = 0; !ready(); i++) {
    if (i > 400) throw Error("Timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};
/** Raw request, so Host and Origin can be anything. */
const raw = (
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
  body?: string,
) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const url = new URL(base);
    const req = rawRequest(
      { host: url.hostname, port: url.port, path, method, headers },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode!, body: text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });

test("pairing codes work once, expire and stop after repeated guesses", async () => {
  const code = auth.issueCode();
  const one = browser();
  await one.client.pair(code.toLowerCase());
  expect(one.jar.cookie).toMatch(/^relay_session=.{40,}/);
  await expect(browser().client.pair(code)).rejects.toMatchObject({
    status: 403,
    code: "denied_scope",
  });

  const late = auth.issueCode();
  time += 6 * 60_000;
  await expect(browser().client.pair(late)).rejects.toMatchObject({
    status: 403,
  });

  const guessed = auth.issueCode();
  for (let i = 0; i < 5; i++)
    await expect(browser().client.pair("0000-000")).rejects.toThrow();
  await expect(browser().client.pair(guessed)).rejects.toMatchObject({
    status: 403,
  });

  const set = await one.send(base + "/api/v1/auth/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: auth.issueCode() }),
  });
  expect(set.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Strict/);
});

test("unapproved hosts and origins are refused everywhere", async () => {
  const tab = await paired();
  const host = new URL(base).host;
  const cookie = tab.jar.cookie;
  for (const path of ["/", "/api/v1/snapshot", "/api/v1/health"])
    expect((await raw(path, { host: "evil.example" })).status).toBe(403);
  expect(
    (await raw("/api/v1/snapshot", { cookie, origin: "http://evil.example" }))
      .status,
  ).toBe(403);
  expect(
    (await raw("/api/v1/snapshot", { cookie, "sec-fetch-site": "same-site" }))
      .status,
  ).toBe(403);
  expect((await raw("/api/v1/snapshot", { cookie })).status).toBe(200);
  const page = await raw("/", { host });
  expect(page).toMatchObject({ status: 200, body: "<title>Relay</title>" });

  // A write needs cookie, matching Origin and token; any one missing fails.
  const { csrfToken } = (await (
    await tab.send(base + "/api/v1/auth/session")
  ).json()) as { csrfToken: string };
  const good = {
    cookie,
    origin: base,
    "x-relay-csrf": csrfToken,
    "content-type": "application/json",
  };
  const post = (headers: Record<string, string>, id = "w") =>
    raw("/api/v1/projects", headers, "POST", JSON.stringify(newProject(id)));
  const { origin: _o, ...noOrigin } = good;
  const { "x-relay-csrf": _c, ...noToken } = good;
  const { cookie: _k, ...noCookie } = good;
  expect((await post(noOrigin)).status).toBe(403);
  expect((await post(noToken)).status).toBe(403);
  expect((await post({ ...good, "x-relay-csrf": "stale" })).status).toBe(403);
  expect((await post(noCookie)).status).toBe(401);
  expect(store.snapshot().projects).toHaveLength(0);
  expect((await post(good)).status).toBe(200);
});

test("a stale, signed-out or restarted session is rejected", async () => {
  const tab = await paired();
  await tab.client.request("GET /projects", {});
  time += 13 * 60 * 60_000;
  await expect(tab.client.request("GET /projects", {})).rejects.toMatchObject({
    status: 401,
  });

  const other = await paired();
  const cookie = other.jar.cookie;
  await other.client.signOut();
  expect((await raw("/api/v1/projects", { cookie })).status).toBe(401);

  const before = await paired();
  await stop();
  await start();
  expect(
    (await raw("/api/v1/projects", { cookie: before.jar.cookie })).status,
  ).toBe(401);
});

test("malformed input is rejected without writing", async () => {
  const tab = await paired();
  const { csrfToken } = (await (
    await tab.send(base + "/api/v1/auth/session")
  ).json()) as { csrfToken: string };
  const call = async (
    method: string,
    path: string,
    body: string,
    type = "application/json",
  ) => {
    const response = await tab.send(base + "/api/v1" + path, {
      method,
      body,
      headers: { "content-type": type, "x-relay-csrf": csrfToken },
    });
    return [
      response.status,
      ((await response.json()) as { code: string }).code,
    ];
  };
  const bad = [400, "invalid_input"];
  const good = JSON.stringify(newProject("m"));
  expect(await call("POST", "/projects", "{")).toEqual(bad);
  expect(await call("POST", "/projects", "[1]")).toEqual(bad);
  expect(await call("POST", "/projects", "null")).toEqual(bad);
  expect(await call("POST", "/projects", '{"__proto__":{}}')).toEqual(bad);
  expect(await call("POST", "/projects", good, "text/plain")).toEqual(bad);
  expect(
    await call(
      "POST",
      "/projects",
      JSON.stringify({ ...newProject("m"), x: 1 }),
    ),
  ).toEqual(bad);
  expect(
    await call("PATCH", "/projects/a", '{"id":"b","requestId":"r"}'),
  ).toEqual(bad);
  expect(await call("POST", "/sessions", "{}")).toEqual([404, "not_found"]);
  expect(store.snapshot().projects).toHaveLength(0);
});

test("duplicates write once, stale edits conflict, reload shows projects", async () => {
  const tab = await paired();
  const first = await tab.client.request("POST /projects", newProject("a"));
  expect(await tab.client.request("POST /projects", newProject("a"))).toEqual(
    first,
  );
  const edit = { requestId: "e", id: first.id, revision: 0 };
  await tab.client.request("PATCH /projects/{id}", {
    ...edit,
    changes: { manualNote: "left here" },
  });
  await expect(
    tab.client.request("PATCH /projects/{id}", {
      ...edit,
      requestId: "f",
      changes: { manualNote: "lost" },
    }),
  ).rejects.toMatchObject({ status: 409, code: "stale_state" });
  await tab.client.request("PUT /projects/{id}/draft", {
    requestId: "d",
    id: first.id,
    revision: 0,
    body: "next",
    route: "auto",
  });

  // Reload: same cookie jar, a new client without the token in memory.
  const reloaded = httpTransport({ baseUrl: base, fetch: tab.send });
  expect(await reloaded.request("GET /projects", {})).toMatchObject([
    { manualNote: "left here" },
  ]);
  await reloaded.request("POST /projects", newProject("b"));
  expect(await reloaded.request("GET /summaries", {})).toHaveLength(2);
  expect(
    await reloaded.request("GET /projects/{id}/draft", { id: first.id }),
  ).toMatchObject({ body: "next", revision: 1 });
  await expect(
    reloaded.request("POST /scans", { requestId: "s", roots: ["/synthetic"] }),
  ).rejects.toMatchObject({ status: 501, code: "unsupported" });
});

test("a tab keeps working after the browser is paired again", async () => {
  const tab = await paired();
  await tab.client.request("POST /projects", newProject("a"));
  await httpTransport({ baseUrl: base, fetch: tab.send }).pair(
    auth.issueCode(),
  );
  await tab.client.request("POST /projects", newProject("b"));
  expect(store.snapshot().projects).toHaveLength(2);
});

test("a disconnected client replays missed events once", async () => {
  const tab = await paired();
  await tab.client.request("POST /projects", newProject("a"));
  const seen: number[] = [];
  const unsubscribe = tab.client.subscribe(0, (e: Event) => seen.push(e.seq));
  await until(() => seen.length === 1);
  [...tab.open][0]!.close();
  await tab.client.request("POST /projects", newProject("b"));
  await tab.client.request("POST /projects", newProject("c"));
  await until(() => seen.length === 3);
  await tab.client.request("POST /projects", newProject("d"));
  await until(() => seen.length === 4);
  expect(seen).toEqual([1, 2, 3, 4]);
  expect(tab.open.size).toBe(2);
  unsubscribe();
});

test("retired and future cursors stop the subscription", async () => {
  const tab = await paired();
  await tab.client.request("POST /projects", newProject("a"));
  await tab.client.request("POST /projects", newProject("b"));
  store.pruneEvents(1);
  tab.client.subscribe(0, () => expect.unreachable());
  await until(() => tab.stops.length === 1);
  tab.client.subscribe(99, () => expect.unreachable());
  await until(() => tab.stops.length === 2);
  expect(tab.stops).toEqual(["cursor_expired", "cursor_expired"]);
});

test("socket handshake needs session and origin; sign-out closes it", async () => {
  const tab = await paired();
  const url = base.replace("http", "ws") + "/api/v1/events";
  const attempt = (headers: Record<string, string>) =>
    new Promise<string>((resolve) => {
      const socket = new WebSocket(url, { headers } as never);
      socket.onopen = () => {
        socket.close();
        resolve("open");
      };
      socket.onerror = () => resolve("refused");
    });
  const cookie = tab.jar.cookie;
  expect(await attempt({ origin: base })).toBe("refused");
  expect(await attempt({ cookie })).toBe("refused");
  expect(await attempt({ cookie, origin: "http://evil.example" })).toBe(
    "refused",
  );
  expect(await attempt({ cookie, origin: base })).toBe("open");

  await tab.client.request("POST /projects", newProject("a"));
  const seen: number[] = [];
  tab.client.subscribe(0, (e) => seen.push(e.seq));
  await until(() => seen.length === 1);
  await tab.client.signOut();
  await until(() => tab.stops.length === 1);
  expect(tab.stops).toEqual(["signed_out"]);
});

test("injected handlers run behind the same checks; trust helper", async () => {
  await stop();
  let calls = 0;
  await start({
    "POST /scans": (input, { actor }) => {
      calls++;
      expect(actor).toBe("you");
      return { id: input.requestId, status: "scanning", candidates: [] };
    },
  });
  const scan = { requestId: "s", roots: ["/synthetic"] };
  await expect(
    browser().client.request("POST /scans", scan),
  ).rejects.toMatchObject({ status: 401 });
  expect(calls).toBe(0);
  const tab = await paired();
  expect(await tab.client.request("POST /scans", scan)).toMatchObject({
    id: "s",
  });
  const project = await tab.client.request("POST /projects", newProject("t"));
  expect(requireTrust(store, project.id, "metadata").id).toBe(project.id);
  expect(() => requireTrust(store, project.id, "read")).toThrow(/trust/);
  expect(() =>
    requireTrust(store, project.id, "metadata", { remote: true }),
  ).toThrow(/Remote/);
});
