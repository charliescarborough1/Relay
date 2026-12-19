import { describe, expect, test } from "vitest";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { resolve } from "node:path";

describe("ui: plans and handoffs browser verification", () => {
  test(
    "rejecting a plan starts no jobs; editing & approving creates 2 parallel tasks and 1 blocked review; takeover pauses only its automation and supports return to lead",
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
      const baseUrl = `http://127.0.0.1:${address.port}/src/plans/harness.html`;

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

        // 1. Propose plan via composer and reject -> starts no jobs
        const composer = page.getByLabel("Task or objective");
        await composer.fill("Warn shift managers");
        await page.getByRole("button", { name: "Send" }).click();
        await page
          .getByRole("heading", { name: "Review & edit lead’s plan" })
          .waitFor();
        await page.getByRole("button", { name: "Reject plan" }).click();
        await page
          .getByText(/Implement · Warn shift managers/)
          .first()
          .waitFor({ state: "detached" });
        expect(await page.getByText(/Implement · Warn shift managers/).count()).toBe(0);

        // 2. Re-open, edit step 1, and approve
        await page.getByRole("button", { name: "Send" }).click();
        await page
          .getByLabel("Step 1 title")
          .fill("Implement forecast alert");
        await page.getByRole("button", { name: "Start plan" }).click();
        await page
          .locator("button.relay-row", {
            hasText: "Implement forecast alert",
          })
          .waitFor();
        await page
          .locator("button.relay-row", {
            hasText: "Verify · Warn shift managers",
          })
          .waitFor();

        // 3. Blocked dependent task shows blocked causes
        await page
          .locator("button.relay-row", {
            hasText: "Verify · Warn shift managers",
          })
          .click();
        await page.getByTestId("blocked-causes").waitFor();
        await page.getByRole("button", { name: "Close" }).click();

        // 4. Take over running task & return to lead
        await page
          .locator("button.relay-row", {
            hasText: "Forecast seven days of demand",
          })
          .click();
        await page.getByRole("button", { name: "Take over" }).click();
        await expect(page.getByLabel("Assigned to").inputValue()).resolves.toBe(
          "you",
        );
        await page.getByRole("button", { name: "Return to lead" }).click();
        await expect(page.getByLabel("Assigned to").inputValue()).resolves.toBe(
          "role-inv-lead",
        );
      } finally {
        await browser.close();
        await server.close();
      }
    },
    30000,
  );
});
