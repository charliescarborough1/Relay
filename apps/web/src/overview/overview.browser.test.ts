import { describe, expect, test } from "vitest";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { resolve } from "node:path";

describe("ui: overview browser verification (desktop & phone)", () => {
  test("imports selected candidates, finds by task name, resumes from note, and relinks a missing folder", async () => {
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
    const baseUrl = `http://127.0.0.1:${address.port}/src/overview/harness.html`;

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
      await page.getByText("Inventory App").waitFor();

      // 1. Scan preview & import selected candidates
      await page.getByRole("button", { name: "Find projects" }).click();
      await page
        .getByLabel("Parent folders to scan")
        .fill("/synthetic/workspace");
      await page.getByRole("button", { name: "Preview candidates" }).click();
      await page.getByText("Checkout Service").waitFor();
      expect(
        await page
          .getByRole("button", { name: /Import selected/ })
          .isDisabled(),
      ).toBe(true);
      await page.getByRole("checkbox", { name: /Checkout Service/ }).check();
      await page.getByRole("button", { name: /Import selected/ }).click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      expect(await page.getByText("Admin Portal").count()).toBe(0);
      await page.getByText("Checkout Service").waitFor();
      await page.getByText(/scans do not alter project work dates/).waitFor();

      // 2. Relink missing folder on Beat Publisher
      await page.getByText("Folder unavailable").waitFor();
      await page.getByRole("button", { name: "Relink Beat Publisher" }).click();
      await page
        .getByLabel("Updated folder path")
        .fill("/synthetic/beat-publisher-moved");
      await page.getByRole("button", { name: "Relink folder" }).click();
      await page.getByText("/synthetic/beat-publisher-moved").waitFor();

      // 3. Find by task name
      const search = page.getByLabel("Search projects and tasks");
      await search.fill("Sunday forecasts");
      await page.getByText("Sales Forecast").waitFor();
      expect(await page.getByText("Inventory App").count()).toBe(0);

      // 4. Edit next-step note and resume
      await page
        .getByRole("button", { name: "Edit Sales Forecast note" })
        .click();
      await page
        .getByLabel("Where you left off")
        .fill("Resume Sunday MAE check");
      await page.getByRole("button", { name: "Save note" }).click();
      await page.getByText("Resume Sunday MAE check").waitFor();

      await page
        .locator("button.relay-mainrow", { hasText: "Sales Forecast" })
        .click();
      expect(
        await page.evaluate(() => document.body.dataset.openedProject),
      ).toBe("proj-forecast");

      // 5. Phone width (390x844)
      await page.setViewportSize({ width: 390, height: 844 });
      await search.fill("");
      await page.getByText("Inventory App").waitFor();
    } finally {
      await browser.close();
      await server.close();
    }
  }, 30000);
});
