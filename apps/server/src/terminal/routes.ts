import websocket from "@fastify/websocket";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { prefix, routes, type Route } from "@relay/contracts";
import { createGuards, type Auth } from "../auth/index.ts";
import { sendError } from "../http/errors.ts";
import { fail } from "../store/errors.ts";
import type { TerminalManager } from "./manager.ts";

const objectSchema = z.record(z.string(), z.unknown());

function parseBody<K extends Route>(
  key: K,
  request: FastifyRequest,
): z.output<(typeof routes)[K]["input"]> {
  const params = (request.params ?? {}) as Record<string, string>;
  const parsed = objectSchema.safeParse(request.body);
  if (
    !parsed.success ||
    !request.headers["content-type"]?.startsWith("application/json")
  ) {
    fail("invalid_input", "Expected a JSON object");
  }
  if (Object.keys(params).some((name) => name in parsed.data)) {
    fail("invalid_input", "Path fields do not belong in the body");
  }
  const input = routes[key].input.safeParse({ ...parsed.data, ...params });
  if (!input.success) {
    fail("invalid_input", z.prettifyError(input.error));
  }
  return input.data as z.output<(typeof routes)[K]["input"]>;
}

export function createTerminalRoutes(options: {
  manager: TerminalManager;
  auth: Auth;
}) {
  const { manager, auth } = options;
  const guards = createGuards(auth);

  return async function registerTerminal(app: FastifyInstance) {
    await app.register(
      async (api) => {
        api.setErrorHandler(sendError);
        api.addHook("onRequest", async (_, reply) => {
          reply.header("cache-control", "no-store");
        });
        await api.register(websocket, { options: { maxPayload: 64 * 1024 } });

        api.post(
          "/sessions",
          { onRequest: guards.write },
          async (request) => {
            const input = parseBody("POST /sessions", request);
            const actor = guards.session(request).actor;
            return routes["POST /sessions"].output.parse(
              await manager.createSession(actor, input),
            );
          },
        );

        api.post(
          "/sessions/:id/attach",
          { onRequest: guards.write },
          async (request) => {
            const input = parseBody("POST /sessions/{id}/attach", request);
            const actor = guards.session(request).actor;
            return routes["POST /sessions/{id}/attach"].output.parse(
              manager.attachSession(actor, input),
            );
          },
        );

        api.post(
          "/sessions/:id/stop",
          { onRequest: guards.write },
          async (request) => {
            const input = parseBody("POST /sessions/{id}/stop", request);
            const actor = guards.session(request).actor;
            return routes["POST /sessions/{id}/stop"].output.parse(
              manager.stopSession(actor, input),
            );
          },
        );

        api.post(
          "/sessions/:id/move",
          { onRequest: guards.write },
          async (request) => {
            const input = parseBody("POST /sessions/{id}/move", request);
            const actor = guards.session(request).actor;
            return routes["POST /sessions/{id}/move"].output.parse(
              await manager.moveSession(actor, input),
            );
          },
        );

        api.post(
          "/sessions/:id/send",
          { onRequest: guards.write },
          async (request) => {
            const input = parseBody("POST /sessions/{id}/send", request);
            const actor = guards.session(request).actor;
            return routes["POST /sessions/{id}/send"].output.parse(
              manager.sendInput(actor, input),
            );
          },
        );

        api.get(
          "/terminal/:sessionId",
          { websocket: true, onRequest: guards.socket },
          (socket, request) => {
            const { sessionId } = request.params as { sessionId: string };
            manager.openAttachment(sessionId, guards.session(request), socket);
          },
        );
      },
      { prefix },
    );
  };
}
