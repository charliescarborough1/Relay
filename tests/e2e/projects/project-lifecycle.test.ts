import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { snapshot } from "@relay/contracts";
import { expect, test } from "vitest";
import { createLocalServer } from "../../../apps/server/src/bootstrap/local.ts";
import type { Handlers } from "../../../apps/server/src/http/index.ts";
import {
  PLAN_VIEWPORTS,
  launchOfflineChrome,
  openIsolatedPage,
} from "../../e2e/harness/browser.ts";

function createInjectedDiscoveryHandlers(): Handlers {
  const scanCandidates = [
    {
      id: "cand-checkout",
      name: "Checkout Service",
      source: {
        kind: "git" as const,
        canonicalFolder: "/synthetic/discovery/checkout-service",
        repoIdentity: "git:synthetic:checkout-service",
        available: true,
      },
    },
  ];

  return {
    "POST /scans": (input) => ({
      id: `scan-${input.requestId}`,
      status: "complete",
      candidates: scanCandidates,
    }),
    "GET /scans/{id}": ({ id }) => ({
      id,
      status: "complete",
      candidates: scanCandidates,
    }),
    "POST /imports": (input, { actor, store }) => {
      const selected = scanCandidates.filter((c) =>
        input.candidateIds.includes(c.id),
      );
      return selected.map((c) => {
        const project = store.request(actor, "POST /projects", {
          requestId: `${input.requestId}:${c.id}`,
          name: c.name,
          source: c.source,
        });
        const role = store.request(actor, "POST /projects/{id}/roles", {
          requestId: `${input.requestId}:${c.id}:role`,
          id: project.id,
          role: {
            name: "Engineer",
            provider: "fake",
            model: "test",
            instructions: "Implement and test.",
            capabilities: {
              approval: true,
              interrupt: true,
              resume: false,
              steer: false,
              usage: false,
              interactive: false,
            },
            policy: [],
            limits: { seconds: 60, turns: 2 },
            execution: "managed",
          },
        });
        const task = store.request(actor, "POST /projects/{id}/tasks", {
          requestId: `${input.requestId}:${c.id}:task`,
          id: project.id,
          execution: "managed",
          status: "ready",
          task: {
            id: `task-${c.id}`,
            owner: role.id,
            title: "Prepare checkout diff",
            criteria: ["Verify diff before approval"],
            predecessors: [],
            scope: ["src/checkout"],
            outputs: ["diff"],
          },
        });
        const runId = `run-${c.id}`;
        const attemptId = `att-${c.id}`;
        store.mutate(
          actor,
          "seed_attempt",
          { requestId: `${input.requestId}:${c.id}:attempt` },
          (db) => {
            const now = "2026-12-14T00:00:00Z";
            db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?)").run(
              runId,
              task.id,
              0,
              JSON.stringify({
                id: runId,
                revision: 0,
                taskId: task.id,
                execution: "managed",
                state: "waiting",
                attemptIds: [attemptId],
                createdAt: now,
              }),
            );
            db.prepare("INSERT INTO attempts VALUES (?, ?, ?, ?, ?)").run(
              attemptId,
              runId,
              task.id,
              0,
              JSON.stringify({
                id: attemptId,
                revision: 0,
                runId,
                taskId: task.id,
                execution: "managed",
                roleVersion: { ...role, versionId: `${role.id}-v1` },
                providerHandle: "fake-handle-1",
                state: "waiting",
                lease: null,
                heartbeat: now,
                workspaceId: null,
                usage: { tokens: 10, cost: 0 },
                startedAt: now,
                endedAt: null,
                outcome: null,
                retryOf: null,
              }),
            );
            return true;
          },
        );
        store.requestDecision(actor, {
          requestId: `${input.requestId}:${c.id}:decision`,
          id: `dec-${c.id}`,
          attemptId,
          actionDigest: "sha256:synthetic-import-approval",
          scope: ["src/checkout"],
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        return project;
      });
    },
  };
}

/**
 * End-to-end project lifecycle test against the built UI and createLocalServer
 * with a temporary SQLite database and injected synthetic discovery (R-07 pending).
 */
test("qa: e2e import, task assignment, decision approval, and restart recovery", async () => {
  const tempDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "relay-e2e-proj-")),
  );
  const dbPath = path.join(tempDir, "relay.sqlite");
  const handlers = createInjectedDiscoveryHandlers();
  let browser: Awaited<ReturnType<typeof launchOfflineChrome>> | undefined;

  try {
    browser = await launchOfflineChrome();

    // --- Session 1: Pair, import via injected discovery, assign task, approve decision ---
    const first = await createLocalServer(dbPath, handlers);
    try {
      const url1 = await first.app.listen({ host: "127.0.0.1", port: 0 });
      const page = await openIsolatedPage(browser, PLAN_VIEWPORTS[1]!, [url1]);
      try {
        await page.goto(url1);
        await page.getByLabel("Pairing code").fill(first.issueCode());
        await page.getByRole("button", { name: "Pair browser" }).click();
        await page
          .getByText("No projects found in this workspace.")
          .waitFor({ timeout: 5000 });

        // Find projects -> Preview -> Import Checkout Service
        await page.getByRole("button", { name: "All projects" }).click();
        await page.getByRole("button", { name: "Find projects" }).click();
        await page
          .getByLabel("Parent folders to scan")
          .fill("/synthetic/discovery");
        await page.getByRole("button", { name: "Preview candidates" }).click();
        await page.getByRole("checkbox", { name: /Checkout Service/ }).check();
        await page.getByRole("button", { name: /Import selected/ }).click();

        // Open Checkout Service
        await page
          .locator("button.relay-mainrow", { hasText: "Checkout Service" })
          .click();
        await page
          .getByRole("heading", { name: "Checkout Service" })
          .waitFor({ timeout: 5000 });

        // Assign a task to Engineer via the bottom composer
        await page.getByLabel("Assign to").selectOption({ label: "Engineer" });
        const composer = page.getByLabel("Task or objective");
        await composer.fill("Verify synthetic checkout totals");
        await composer.press("Enter");
        await page
          .getByRole("heading", { name: "Verify synthetic checkout totals" })
          .waitFor({ timeout: 5000 });
        await page.getByRole("button", { name: "Close" }).click();

        // Approve the pending decision
        await page.getByRole("button", { name: "Grant" }).click();
        await page
          .getByRole("button", { name: "Grant" })
          .waitFor({ state: "detached", timeout: 5000 });
      } finally {
        await page.context().close();
      }
    } finally {
      await first.app.close();
    }

    // --- Session 2: Restart server on same SQLite DB, re-pair, and verify persisted state ---
    const second = await createLocalServer(dbPath, handlers);
    try {
      const url2 = await second.app.listen({ host: "127.0.0.1", port: 0 });
      const page2 = await openIsolatedPage(browser, PLAN_VIEWPORTS[1]!, [url2]);
      try {
        await page2.goto(url2);
        await page2.getByLabel("Pairing code").fill(second.issueCode());
        await page2.getByRole("button", { name: "Pair browser" }).click();

        await page2
          .getByRole("heading", { name: "Checkout Service" })
          .waitFor({ timeout: 5000 });
        await page2
          .getByText("Verify synthetic checkout totals")
          .waitFor({ timeout: 5000 });
        const state = snapshot.parse(
          await page2.evaluate(async () =>
            (await fetch("/api/v1/snapshot")).json(),
          ),
        );
        const role = state.roles.find((r) => r.name === "Engineer");
        expect(role).toBeDefined();
        expect(
          state.tasks.find(
            (t) => t.title === "Verify synthetic checkout totals",
          ),
        ).toMatchObject({ owner: role!.id, projectId: role!.projectId });
        expect(state.decisions).toMatchObject([
          {
            id: "dec-cand-checkout",
            response: "grant",
            resolvingEvent: expect.any(Number),
          },
        ]);
        expect(await page2.getByRole("button", { name: "Grant" }).count()).toBe(
          0,
        );
      } finally {
        await page2.context().close();
      }
    } finally {
      await second.app.close();
    }
  } finally {
    await browser?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}, 45000);
