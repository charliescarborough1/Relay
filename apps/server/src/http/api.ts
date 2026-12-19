import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import type { FastifyInstance, HTTPMethods } from "fastify";
import { z } from "zod";
import {
  prefix,
  browserSession,
  routes,
  type Input,
  type Output,
  type Route,
} from "@relay/contracts";
import {
  checkBoundary,
  cookieName,
  createGuards,
  requireOrigin,
  type Auth,
  type Session,
} from "../auth/index.ts";
import { fail } from "../store/errors.ts";
import type { Store } from "../store/index.ts";
import { sendError } from "./errors.ts";
import { serveEvents } from "./events.ts";

/**
 * Supplies routes the store does not, such as discovery. The session and input
 * are already verified; a mutating handler owns its idempotency (store.mutate).
 */
export type Handlers = {
  [K in Route]?: (
    input: z.output<(typeof routes)[K]["input"]>,
    context: { actor: string; store: Store },
  ) => Output<K> | Promise<Output<K>>;
};

const object = z.record(z.string(), z.unknown());

const sessionInfo = (session: Session) => ({
  csrfToken: session.csrfToken,
  expiresAt: new Date(session.expiresAt).toISOString(),
});

export function createApi(options: {
  store: Store;
  auth: Auth;
  handlers?: Handlers;
}) {
  const { store, auth } = options;
  const handlers: Handlers = {
    "GET /health": () => ({ ok: true }),
    "GET /providers": () => [],
    ...options.handlers,
  };
  const guards = createGuards(auth);

  return async function register(app: FastifyInstance) {
    await app.register(cookie);
    app.addHook("onRequest", async (request, reply) => {
      // Node leaves a refused upgrade's connection open, which would pile up
      // sockets and stall shutdown. Accepted upgrades never "finish" here.
      if (request.headers.upgrade)
        reply.raw.once("finish", () => request.raw.socket.destroy());
      reply.headers({
        "content-security-policy":
          "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cross-origin-resource-policy": "same-origin",
      });
      try {
        checkBoundary(request);
      } catch (error) {
        return sendError(error, request, reply);
      }
    });

    await app.register(
      async (api) => {
        api.setErrorHandler(sendError);
        api.setNotFoundHandler((_, reply) =>
          reply.code(404).send({ code: "not_found", message: "No such route" }),
        );
        api.addHook("onRequest", async (_, reply) => {
          reply.header("cache-control", "no-store");
        });
        await api.register(websocket, { options: { maxPayload: 4096 } });

        api.post(
          browserSession.path,
          {
            onRequest: async (request) => requireOrigin(request),
            bodyLimit: 1024,
          },
          async (request, reply) => {
            const body = browserSession.claim.safeParse(request.body);
            if (!body.success) fail("invalid_input", "Expected a pairing code");
            const session =
              auth.claim(body.data.code) ??
              fail("denied_scope", "Pairing code is wrong, used or expired");
            reply.setCookie(cookieName, session.id, {
              path: "/",
              httpOnly: true,
              sameSite: "strict",
              expires: new Date(session.expiresAt),
            });
            return sessionInfo(session);
          },
        );
        api.get(
          browserSession.path,
          { onRequest: guards.read },
          async (request) => sessionInfo(guards.session(request)),
        );
        api.delete(
          browserSession.path,
          { onRequest: guards.write },
          async (request, reply) => {
            auth.revoke(guards.session(request).id);
            reply.clearCookie(cookieName, { path: "/" });
            return { ok: true };
          },
        );

        api.get(
          "/events",
          { websocket: true, onRequest: guards.socket },
          (socket, request) =>
            serveEvents(socket, store, auth, guards.session(request)),
        );

        for (const key of Object.keys(routes) as Route[]) {
          const [method, path] = key.split(" ") as [HTTPMethods, string];
          // Interactive session routes belong to the terminal jobs.
          if (path.startsWith("/sessions")) continue;
          const open = key === "GET /health";
          api.route({
            method,
            url: path.replace(/\{(\w+)\}/g, ":$1"),
            ...(open
              ? {}
              : { onRequest: method === "GET" ? guards.read : guards.write }),
            handler: async (request) => {
              const params = request.params as Record<string, string>;
              let body: Record<string, unknown> = {};
              if (method !== "GET") {
                const parsed = object.safeParse(request.body);
                if (
                  !parsed.success ||
                  !request.headers["content-type"]?.startsWith(
                    "application/json",
                  )
                )
                  fail("invalid_input", "Expected a JSON object");
                body = parsed.data;
                if (Object.keys(params).some((name) => name in body))
                  fail(
                    "invalid_input",
                    "Path fields do not belong in the body",
                  );
              }
              const input = routes[key].input.safeParse({ ...body, ...params });
              if (!input.success)
                fail("invalid_input", z.prettifyError(input.error));
              const actor = open ? "" : guards.session(request).actor;
              const handler = handlers[key];
              const result = handler
                ? await handler(input.data as never, { actor, store })
                : store.request(actor, key, input.data as Input<Route>);
              return routes[key].output.parse(result);
            },
          });
        }
      },
      { prefix },
    );
  };
}
