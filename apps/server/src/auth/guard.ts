import type { FastifyReply, FastifyRequest } from "fastify";
import { fail, StoreError } from "../store/errors.ts";
import type { Store } from "../store/index.ts";
import { same, type Auth, type Session } from "./auth.ts";

export const cookieName = "relay_session";
export const csrfHeader = "x-relay-csrf";

/** Thrown when there is no valid session; sent as 401. */
export class Unauthenticated extends StoreError {
  constructor() {
    super("unauthenticated", "Pair this browser again");
  }
}

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * DNS rebinding and cross-site defence for every request, before auth: a
 * loopback peer, our own Host, and no foreign Origin.
 */
export function checkBoundary(request: FastifyRequest) {
  const { remoteAddress, localPort } = request.socket;
  const host = request.headers.host;
  if (!remoteAddress || !loopback.has(remoteAddress))
    fail("denied_scope", "Loopback only");
  if (
    !["127.0.0.1", "localhost", "[::1]"].some(
      (name) => host === `${name}:${localPort}`,
    )
  )
    fail("denied_scope", "Unknown host");
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`)
    fail("denied_scope", "Unapproved origin");
}

/** Browsers omit Origin on same-origin GETs, so only writes and sockets need it. */
export function requireOrigin(request: FastifyRequest) {
  if (request.headers.origin !== `http://${request.headers.host}`)
    fail("denied_scope", "Unapproved origin");
}

export function createGuards(auth: Auth) {
  const session = (request: FastifyRequest): Session => {
    const site = request.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none")
      fail("denied_scope", "Cross-site request");
    const found = auth.find(request.cookies[cookieName]);
    if (!found) throw new Unauthenticated();
    return found;
  };
  return {
    /** The verified session; take the actor from here, never from the body. */
    session,
    /** onRequest hook for authenticated reads. */
    read: async (request: FastifyRequest, _: FastifyReply) => {
      session(request);
    },
    /** onRequest hook for anything that changes state. */
    write: async (request: FastifyRequest, _: FastifyReply) => {
      const { csrfToken } = session(request);
      requireOrigin(request);
      const sent = request.headers[csrfHeader];
      if (typeof sent !== "string" || !same(sent, csrfToken))
        fail("denied_scope", "Missing or stale request token");
    },
    /** onRequest hook for WebSocket upgrades (browsers cannot add headers). */
    socket: async (request: FastifyRequest, _: FastifyReply) => {
      session(request);
      requireOrigin(request);
    },
  };
}

const trust = ["metadata", "read", "isolated"] as const;

/** For later routes that touch a project's files or a provider. */
export function requireTrust(
  store: Store,
  projectId: string,
  minimum: (typeof trust)[number],
  options: { remote?: boolean } = {},
) {
  const project =
    store.snapshot().projects.find((p) => p.id === projectId) ??
    fail("not_found", "No such project");
  if (trust.indexOf(project.trust) < trust.indexOf(minimum))
    fail("denied_scope", `Project trust must be at least ${minimum}`);
  if (options.remote && !project.remoteAllowed)
    fail("denied_scope", "Remote providers are disabled for this project");
  return project;
}
