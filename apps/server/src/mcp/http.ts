import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { same } from "../auth/auth.ts";
import type { McpContext, McpHandler } from "./server.ts";
import { JSON_RPC_ERRORS, type JsonRpcResponse } from "./types.ts";

export const MCP_PATH = "/mcp";
export const MCP_SESSION_HEADER = "mcp-session-id";

interface McpSessionState {
  id: string;
  actor: string;
  clientName?: string;
  createdAt: number;
}

export function createMcpRoutes(options: {
  handler: McpHandler;
  token: string;
  path?: string;
}) {
  const { handler, token, path = MCP_PATH } = options;
  const sessions = new Map<string, McpSessionState>();

  function verifyBearer(request: FastifyRequest, reply: FastifyReply): boolean {
    const authHeader = request.headers.authorization;
    if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      void reply.code(401).send({
        code: "unauthenticated",
        message: "Missing or invalid MCP bearer token",
      });
      return false;
    }
    const provided = authHeader.slice("Bearer ".length).trim();
    if (!provided || !same(provided, token)) {
      void reply.code(401).send({
        code: "unauthenticated",
        message: "Missing or invalid MCP bearer token",
      });
      return false;
    }
    return true;
  }

  return async function registerMcp(app: FastifyInstance) {
    app.get(path, async (request, reply) => {
      if (!verifyBearer(request, reply)) return;
      return reply
        .code(405)
        .header("allow", "POST, DELETE")
        .header("cache-control", "no-store")
        .send({
          code: "unsupported",
          message: "Use POST /mcp for JSON-RPC requests",
        });
    });

    app.delete(path, async (request, reply) => {
      if (!verifyBearer(request, reply)) return;
      const sessionId = request.headers[MCP_SESSION_HEADER];
      if (typeof sessionId === "string") {
        sessions.delete(sessionId);
      }
      return reply.code(204).header("cache-control", "no-store").send();
    });

    app.post(path, { bodyLimit: 1024 * 1024 }, async (request, reply) => {
      if (!verifyBearer(request, reply)) return;
      reply.header("cache-control", "no-store");

      const headerSessionId =
        typeof request.headers[MCP_SESSION_HEADER] === "string"
          ? request.headers[MCP_SESSION_HEADER]
          : undefined;
      let session = headerSessionId ? sessions.get(headerSessionId) : undefined;

      const body = request.body;
      const isBatch = Array.isArray(body);
      const messages = isBatch ? body : [body];

      if (isBatch && messages.length === 0) {
        return reply.code(400).send({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: "Empty JSON-RPC batch",
          },
        });
      }

      const responses: JsonRpcResponse[] = [];
      for (const msg of messages) {
        const ctx: McpContext = {
          actor: session?.actor ?? "mcp",
          clientName: session?.clientName,
        };
        const response = await handler.handleMessage(
          msg,
          ctx,
          (actor, clientName) => {
            if (!session) {
              const id = randomBytes(16).toString("base64url");
              session = { id, actor, clientName, createdAt: Date.now() };
              sessions.set(id, session);
            } else {
              session.actor = actor;
              session.clientName = clientName;
            }
          },
        );
        if (response) responses.push(response);
      }

      if (session) {
        reply.header(MCP_SESSION_HEADER, session.id);
      }

      if (responses.length === 0) {
        return reply.code(202).send();
      }
      return reply.code(200).send(isBatch ? responses : responses[0]);
    });
  };
}
