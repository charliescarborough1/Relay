import { describe, expect, test } from "vitest";
import {
  availability,
  event,
  usage,
  type Adapter,
  type Event,
} from "@relay/contracts";
import type { z } from "zod";
import type { attempt, decision } from "@relay/contracts";

type Attempt = z.infer<typeof attempt>;
type Decision = z.infer<typeof decision>;

export interface ConformanceContext {
  attempt: Attempt;
  decision: Decision;
}

/**
 * Shared offline provider conformance suite validating @relay/contracts Adapter invariants.
 * Reusable by R-15 (fake/Codex), R-19 (Claude Code), and R-20 (Ollama).
 */
export function runProviderConformanceSuite(
  suiteName: string,
  createAdapter: () => Adapter,
  getContext: () => ConformanceContext,
) {
  describe(`provider conformance: ${suiteName}`, () => {
    test("health() returns valid availability and explicit capability matrix", async () => {
      const adapter = createAdapter();
      const health = availability.parse(await adapter.health());
      expect(health.provider.length).toBeGreaterThan(0);
      expect(typeof health.available).toBe("boolean");
    });

    test("start() returns handle and events() yields valid v1 events with monotonic seq", async () => {
      const adapter = createAdapter();
      const { attempt: ctx } = getContext();
      const handle = await adapter.start(ctx);
      expect(handle.trim().length).toBeGreaterThan(0);

      const collected: Event[] = [];
      for await (const raw of adapter.events(ctx)) {
        collected.push(event.parse(raw));
      }
      expect(collected.length).toBeGreaterThan(0);
      for (let i = 1; i < collected.length; i++) {
        expect(collected[i]!.seq).toBeGreaterThan(collected[i - 1]!.seq);
      }
    });

    test("respond(), interrupt(), resume(), steer(), and usage() honour capability matrix", async () => {
      const adapter = createAdapter();
      const health = availability.parse(await adapter.health());
      const { attempt: ctx, decision: dec } = getContext();

      await adapter.start(ctx);

      if (health.capabilities.approval) {
        await expect(adapter.respond(ctx, dec)).resolves.toBeUndefined();
      } else {
        await expect(adapter.respond(ctx, dec)).rejects.toThrow();
      }

      if (health.capabilities.interrupt) {
        await expect(adapter.interrupt(ctx)).resolves.toBeUndefined();
      } else {
        await expect(adapter.interrupt(ctx)).rejects.toThrow();
      }

      if (health.capabilities.resume) {
        const resumed = await adapter.resume(ctx);
        expect(resumed.trim().length).toBeGreaterThan(0);
      } else {
        await expect(adapter.resume(ctx)).rejects.toThrow();
      }

      if (health.capabilities.steer) {
        await expect(adapter.steer(ctx, "Focus on tests")).resolves.toBeUndefined();
      } else {
        await expect(adapter.steer(ctx, "Focus on tests")).rejects.toThrow();
      }

      const u = usage.parse(await adapter.usage(ctx));
      if (!health.capabilities.usage) {
        expect(u.tokens).toBeNull();
        expect(u.cost).toBeNull();
      }
    });
  });
}
