import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";

import { StoreError, type Code } from "../store/errors.ts";

const statuses: Record<Code, number> = {
  invalid_input: 400,
  unauthenticated: 401,
  internal_error: 500,
  denied_scope: 403,
  not_found: 404,
  stale_state: 409,
  cursor_expired: 410,
  unsupported: 501,
  provider_unavailable: 503,
};

/** Every error leaves as a contract `failure`; internals are not echoed. */
export function sendError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (error instanceof StoreError)
    return reply
      .code(statuses[error.code])
      .send({ code: error.code, message: error.message });
  const status = (error as FastifyError).statusCode;
  if (status && status >= 400 && status < 500)
    return reply
      .code(status)
      .send({ code: "invalid_input", message: "Malformed request" });
  request.log.error(error);

  return reply
    .code(500)
    .send({ code: "internal_error", message: "Internal error" });
}
