import type { FastifyInstance } from "fastify";
import type { Adapter, Transport } from "@relay/contracts";
import { ordered } from "./migrations.ts";
import { coreMigration } from "../store/database.ts";
import { queueMigration } from "../scheduler/migration.ts";
import { summaryMigration } from "../summaries/index.ts";
export { ordered, type Migration } from "./migrations.ts";
export const migrations = ordered([
  coreMigration,
  queueMigration,
  summaryMigration,
]);
export interface Registry {
  store?: Transport;
  providers: Map<string, Adapter>;
  routes: Partial<
    Record<
      "auth" | "http" | "terminal" | "discovery" | "runs" | "plans",
      (app: FastifyInstance) => Promise<void>
    >
  >;
}
export const registry: Registry = { providers: new Map(), routes: {} };
