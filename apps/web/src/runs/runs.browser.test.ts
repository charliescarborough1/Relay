import { describe, expect, test } from "vitest";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { resolve } from "node:path";

describe("ui: runs and decisions browser verification", () => {
  test(
    "links decisions back to task, shows run panel with diff artifact, resolves single-use decision, and renders managed activity without shell prompt",
    async () => {
      const root = resolve(import.meta.dirname, "../..");
      const server = await createServer({
        root,
        server: { host: "127.0.0.1", port: 0, strictPort: false },
        logLevel: "silent",
      });
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") {
        await server.close();
        throw new Error("Vite server did not bind to a TCP port");
      }
      const baseUrl = `http://127.0.0.1:${address.port}/src/runs/harness.html`;

      const browser = await chromium.launch({ channel: "chrome" });
      try {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 900 },
        });
        await page.route("**/*", (route) =>
          route.request().url().startsWith(`http://127.0.0.1:${address.port}/`)
            ? route.continue()
            : route.abort(),
        );

        await page.goto(baseUrl);
        await page.getByRole("heading", { name: "Inventory App" }).waitFor();

        // 1. Decision links back to its task
        await page
          .getByRole("button", { name: /View task: Forecast seven days/ })
          .click();
        await page.getByTestId("run-panel").waitFor();

        // 2. Run panel displays provider, scope, and diff artifact
        await page.getByText("DIFF ·").waitFor();
        await page.getByText(/flagLowHistory/).waitFor();

        // 3. Single-use Grant resolves the decision
        await page
          .getByTestId("run-panel")
          .getByRole("button", { name: "Grant" })
          .click();
        await page
          .getByTestId("run-panel")
          .getByRole("button", { name: "Grant" })
          .waitFor({ state: "detached" });

        await page.getByRole("button", { name: "Close" }).click();

        // 4. Managed activity pane displays without a shell prompt
        await page.getByRole("tab", { name: "Terminals" }).click();
        await page.getByTestId("pane-feed-1").waitFor();
        expect(
          await page
            .getByTestId("terminal-pane-1")
            .locator(".relay-prompt")
            .count(),
        ).toBe(0);
      } finally {
        await browser.close();
        await server.close();
      }
    },
    30000,
  );
});
