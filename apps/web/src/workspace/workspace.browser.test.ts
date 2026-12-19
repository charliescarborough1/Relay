import { describe, expect, test } from "vitest";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { resolve } from "node:path";

describe("ui: workspace browser verification (desktop & phone)", () => {
  test.each([1440, 390])(
    "%i px exercises project switching, tabs, role edit, task takeover, draft retention, unavailable provider guidance, and empty normal mode",
    async (width) => {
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
      const baseUrl = `http://127.0.0.1:${address.port}/src/workspace/harness.html`;

      const browser = await chromium.launch({ channel: "chrome" });
      try {
        const page = await browser.newPage({
          viewport: { width, height: width === 390 ? 844 : 900 },
        });
        await page.route("**/*", (route) =>
          route.request().url().startsWith(`http://127.0.0.1:${address.port}/`)
            ? route.continue()
            : route.abort(),
        );

        await page.goto(baseUrl);
        await page.getByRole("heading", { name: "Inventory App" }).waitFor();

        // Retain drafts across project switches
        const composer = page.getByLabel("Task or objective");
        await composer.fill("Check stock thresholds");
        if (width === 390) await page.getByLabel("Toggle sidebar").click();
        await page.getByRole("button", { name: "Sales Forecast", exact: true }).click();
        await page.getByRole("heading", { name: "Sales Forecast" }).waitFor();
        await expect(composer.inputValue()).resolves.toBe("");

        if (width === 390) await page.getByLabel("Toggle sidebar").click();
        await page.getByRole("button", { name: "Inventory App", exact: true }).click();
        await page.getByRole("heading", { name: "Inventory App" }).waitFor();
        await expect(composer.inputValue()).resolves.toBe(
          "Check stock thresholds",
        );

        // Switch tabs & check unavailable provider setup guidance
        await page.getByRole("tab", { name: /Team/ }).click();
        await page.getByText("Some role providers need setup").waitFor();

        // Change a role
        await page.getByRole("button", { name: /Engineer/ }).click();
        await page.getByRole("heading", { name: "Edit role" }).waitFor();
        await page.getByLabel("Instructions").fill("Implement and test.");
        await page.getByRole("button", { name: "Save role" }).click();
        await page.getByText("Implement and test.").waitFor();

        // Check Activity and Terminals mount slot
        await page.getByRole("tab", { name: "Activity" }).click();
        await page.getByText(/Updated role Engineer/).waitFor();
        await page.getByRole("tab", { name: "Terminals" }).click();
        await page.getByTestId("terminal-mount-slot").waitFor();

        // Back to Work and take over a task
        await page.getByRole("tab", { name: "Work" }).click();
        await page
          .locator("button.relay-row", {
            hasText: "Forecast seven days of demand",
          })
          .click();
        await page.getByRole("button", { name: "Take over" }).click();
        await expect(page.getByLabel("Assigned to").inputValue()).resolves.toBe(
          "you",
        );
        await page.getByRole("button", { name: "Close" }).click();

        // 2. Phone width (390x844)
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByLabel("Toggle sidebar").click();
        await page.getByRole("button", { name: /Inbox/ }).click();
        await page.getByRole("heading", { name: "Inbox" }).waitFor();

        // 3. Normal mode with empty snapshot shows no fake data
        await page.goto(`${baseUrl}?mode=empty`);
        await page.getByText("No projects found in this workspace.").waitFor();
        const bodyText = await page.locator("body").innerText();
        expect(bodyText).not.toContain("Inventory App");
        expect(bodyText).not.toContain("Fixture 1");
      } finally {
        await browser.close();
        await server.close();
      }
    },
    30000,
  );
});
