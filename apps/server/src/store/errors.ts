import type { z } from "zod";
import type { failure } from "@relay/contracts";

export type Code = z.infer<typeof failure>["code"];

/** Carries a contract `failure` code; the HTTP layer can send it as is. */
export class StoreError extends Error {
  constructor(
    readonly code: Code,
    message: string,
  ) {
    super(message);
    this.name = "StoreError";
  }
}

export function fail(code: Code, message: string): never {
  throw new StoreError(code, message);
}
