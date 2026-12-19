import { describe, expect, test } from "vitest";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { resolve } from "node:path";

describe("ui: R-22 recovery, accessibility, and responsive polish", () => {
  test(
    "completes project switch, decision, takeover, and terminal reconnection via keyboard with focus return, trust selector, backup guidance, and no horizontal overflow",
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
      const baseUrl = `http://127.0.0.1:${address.port}/src/workspace/polishHarness.html`;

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

        // 1. Project trust selector
        const trust = page.getByLabel("Project trust");
        await expect(trust.inputValue()).resolves.toBe("isolated");
        await trust.selectOption("read");
        await expect(trust.inputValue()).resolves.toBe("read");

        // 2. Keyboard project switch: Sales Forecast -> Inventory App
        const salesBtn = page.getByRole("button", { name: "Sales Forecast", exact: true });
        await salesBtn.focus();
        await page.keyboard.press("Enter");
        await page.getByRole("heading", { name: "Sales Forecast" }).waitFor();

        const invBtn = page.getByRole("button", { name: "Inventory App", exact: true });
        await invBtn.focus();
        await page.keyboard.press("Enter");
        await page.getByRole("heading", { name: "Inventory App" }).waitFor();

        // 3. Keyboard decision resolution
        const grantBtn = page.getByRole("button", { name: "Grant" }).first();
        await grantBtn.focus();
        await page.keyboard.press("Enter");
        await grantBtn.waitFor({ state: "detached" });

        // 4. Keyboard task takeover + Escape focus return
        const taskRow = page.locator("button.relay-row", {
          hasText: "Forecast seven days of demand",
        });
        await taskRow.focus();
        await page.keyboard.press("Enter");
        await page.getByRole("button", { name: "Take over" }).waitFor();
        await page.getByRole("button", { name: "Take over" }).focus();
        await page.keyboard.press("Enter");
        await page.getByRole("button", { name: "Take over" }).waitFor({
          state: "detached",
        });
        await expect(page.getByLabel("Assigned to").inputValue()).resolves.toBe(
          "you",
        );
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Take over" }).waitFor({
          state: "detached",
        });
        expect(
          await page.evaluate(() =>
            document.activeElement?.textContent?.includes(
              "Forecast seven days of demand",
            ),
          ),
        ).toBe(true);

        // 5. Backup & restore guidance + focus return
        const backupBtn = page.getByRole("button", {
          name: /Backup & restore/,
        });
        await backupBtn.focus();
        await page.keyboard.press("Enter");
        await page
          .getByRole("heading", { name: "Backup & restore guidance" })
          .waitFor();
        await page.getByText(/scripts\/maintenance/).waitFor();
        await page.keyboard.press("Escape");
        await page
          .getByRole("heading", { name: "Backup & restore guidance" })
          .waitFor({ state: "detached" });
        expect(
          await page.evaluate(() =>
            document.activeElement?.textContent?.includes("Backup"),
          ),
        ).toBe(true);

        // 6. Keyboard terminal switch (Ctrl + `) and reconnection with zero unintended keystrokes
        await page.keyboard.press("Control+Backquote");
        await page.getByTestId("terminal-pane-0").waitFor();
        await page
          .getByLabel("Pane 2 agent")
          .selectOption("proj-forecast:role-fc-eng");
        const reconnectBtn = page.getByRole("button", { name: "Reconnect" });
        await reconnectBtn.waitFor();
        await reconnectBtn.focus();
        await page.keyboard.press("Enter");
        await reconnectBtn.waitFor({ state: "detached" });

        // 7. Offline banner check
        await page.evaluate(() => window.dispatchEvent(new Event("offline")));
        await page.getByRole("button", { name: "Retry connection" }).waitFor();
        await page.evaluate(() => window.dispatchEvent(new Event("online")));

        // 8. Check desktop & phone viewports have no horizontal overflow
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <= window.innerWidth + 1,
          ),
        ).toBe(true);

        await page.setViewportSize({ width: 390, height: 844 });
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <= window.innerWidth + 1,
          ),
        ).toBe(true);
      } finally {
        await browser.close();
        await server.close();
      }
    },
    60000,
  );
});
