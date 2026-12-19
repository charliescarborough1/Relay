import { describe, expect, test } from "vitest";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { resolve } from "node:path";

describe("ui: terminals browser verification (desktop & phone)", () => {
  test(
    "supports two projects in one grid, focused paste/input, missing-session reconnect/restart, maximize/Escape, and mobile 1-pane default",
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
      const baseUrl = `http://127.0.0.1:${address.port}/src/terminals/harness.html`;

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
        await page.getByTestId("terminal-pane-0").waitFor();
        await page.getByTestId("terminal-pane-1").waitFor();

        // 1. Choose two projects in one grid (switch pane 2 to Sales Forecast / Engineer)
        await page
          .getByLabel("Pane 2 agent")
          .selectOption("proj-forecast:role-fc-eng");

        // 2. Missing/interrupted session shows Reconnect and Restart session choices
        await page
          .getByText(/Session interrupted/)
          .waitFor();
        await page.getByRole("button", { name: "Reconnect" }).waitFor();
        await page.getByRole("button", { name: "Restart session" }).waitFor();

        // 3. Reconnect attaches cleanly without starting a duplicate process
        await page.getByRole("button", { name: "Reconnect" }).click();
        await page
          .getByText(/Session interrupted/)
          .waitFor({ state: "detached" });
        expect(await page.getByText(/Session interrupted/).count()).toBe(0);

        // 4. One input/paste reaches only the single focused pane
        const input1 = page.getByLabel("Pane 1 input");
        await input1.click();
        await input1.fill("echo hello-pane-1");
        await page.getByRole("button", { name: "Submit pane 1" }).click();
        await page
          .getByTestId("terminal-pane-0")
          .getByText(/echo hello-pane-1/)
          .waitFor();
        expect(
          await page
            .getByTestId("terminal-pane-1")
            .getByText(/echo hello-pane-1/)
            .count(),
        ).toBe(0);

        // 4b. Regression: typing directly into xterm fills horizontally, not one character per line
        const xtermHost = page
          .getByTestId("terminal-pane-0")
          .locator(".relay-xterm-host");
        await xtermHost.click();
        await page.keyboard.type("cat");
        await page
          .getByTestId("terminal-pane-0")
          .getByText(/cat/)
          .waitFor();
        expect(
          await page
            .getByTestId("terminal-pane-0")
            .getByText(/❯ c/)
            .count(),
        ).toBe(0);

        // 5. Maximize and Escape restore
        await page.getByLabel("Maximize pane 1").click();
        expect(await page.getByTestId("terminal-pane-1").count()).toBe(0);
        await page.keyboard.press("Escape");
        await page.getByTestId("terminal-pane-1").waitFor();

        // 6. Sidebar hide toggle
        await page.getByLabel("Hide sidebar").click();
        expect(
          await page.evaluate(() => document.body.classList.contains("wide")),
        ).toBe(true);

        // 7. Mobile width (390x844) defaults to 1 pane
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid^="terminal-pane-"]').length === 1,
        );

        // 8. Regression: xterm pane height stays bounded inside Workspace scroll/termview container
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.evaluate(() => {
          const main = document.querySelector(".relay-main");
          const termview = document.querySelector(".relay-termview");
          if (!main || !termview) return;
          const scroll = document.createElement("div");
          scroll.className = "relay-scroll";
          const content = document.createElement("div");
          content.className = "relay-content termview";
          const slot = document.createElement("div");
          slot.className = "relay-grow";
          slot.style.display = "flex";
          slot.style.flexDirection = "column";
          slot.style.minHeight = "0";
          slot.appendChild(termview);
          content.appendChild(slot);
          scroll.appendChild(content);
          main.appendChild(scroll);
        });
        await page.locator(".relay-xterm-host .xterm").first().waitFor();
        const initialPaneHeight = await page.evaluate(() => {
          const pane = document.querySelector('[data-testid="terminal-pane-0"]');
          return pane?.getBoundingClientRect().height ?? 0;
        });
        await page.waitForTimeout(600);
        const settledPaneHeight = await page.evaluate(() => {
          const pane = document.querySelector('[data-testid="terminal-pane-0"]');
          return pane?.getBoundingClientRect().height ?? 0;
        });
        expect(initialPaneHeight).toBeGreaterThan(200);
        expect(Math.abs(settledPaneHeight - initialPaneHeight)).toBeLessThanOrEqual(2);
      } finally {
        await browser.close();
        await server.close();
      }
    },
    30000,
  );
});
