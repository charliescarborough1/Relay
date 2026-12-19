import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createLocalServer } from "../apps/server/src/bootstrap/local.ts";
const { app, issueCode } = await createLocalServer(":memory:");
try {
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      route
        .request()
        .url()
        .startsWith(url + "/") || route.request().url().startsWith("file:")
        ? route.continue()
        : route.abort(),
    );
    page.setDefaultTimeout(6000);
    await page.goto(url);
    await page.getByLabel("Pairing code").fill("incorrect");
    await page.getByRole("button", { name: "Pair browser" }).click();
    await page.getByRole("alert").waitFor();
    await page.getByLabel("Pairing code").fill(issueCode());
    await page.getByRole("button", { name: "Pair browser" }).click();
    await page
      .getByText("No projects found in this workspace.")
      .waitFor({ timeout: 5000 });
    assert.doesNotMatch(
      await page.locator("body").innerText(),
      /Inventory App|Fixture 1/,
    );
    assert(
      !(await page.evaluate(() => document.cookie.includes("relay_session"))),
    );
    await page.getByText("New project", { exact: true }).click();
    await page.getByLabel("Project name").fill("Local smoke project");
    await page.getByRole("button", { name: "Create project" }).click();
    await page.getByRole("heading", { name: "Local smoke project" }).waitFor();
    await page.reload();
    await page.getByRole("heading", { name: "Local smoke project" }).waitFor();
    await page.goto(url + "/?demo=1");
    await page
      .getByRole("heading", { name: "Inventory App" })
      .waitFor({ timeout: 5000 });
    page.setDefaultTimeout(5000);
    assert.doesNotMatch(
      await page.locator("body").innerText(),
      /Local smoke project/,
    );
    const all = page.getByRole("button", { name: "All projects" });
    await all.click();
    await page.getByRole("button", { name: "Find projects" }).click();
    await page.getByLabel("Parent folders to scan").fill("/synthetic/root");
    await page.getByRole("button", { name: "Preview candidates" }).click();
    await page.getByRole("checkbox", { name: /Checkout Service/ }).check();
    await page.getByRole("button", { name: /Import selected/ }).click();
    await page
      .locator("button.relay-mainrow", { hasText: "Checkout Service" })
      .click();
    await page.getByRole("heading", { name: "Checkout Service" }).waitFor();
    await all.click();
    await page.getByLabel("Search projects and tasks").fill("Sunday forecasts");
    await page
      .locator("button.relay-mainrow", { hasText: "Sales Forecast" })
      .click();
    await page.getByRole("heading", { name: "Sales Forecast" }).waitFor();
    for (const mode of ["manual", "folder"]) {
      await all.click();
      await page
        .getByRole("button", { name: "Add project", exact: true })
        .click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Project type").selectOption(mode);
      await dialog.getByLabel("Project name").fill("Smoke " + mode);
      if (mode === "folder")
        await dialog.getByLabel("Folder path").fill("/synthetic/example");
      await dialog.getByRole("button", { name: "Create project" }).click();
      await page.getByRole("heading", { name: "Smoke " + mode }).waitFor();
    }
    if (process.argv[2]) {
      await page.goto(pathToFileURL(resolve(process.argv[2])).href);
      const body = await page.locator("body").innerText();
      console.log(body.slice(0, 550));
      assert.match(body, /Inventory App/);
    }
  } finally {
    await browser.close();
  }
} finally {
  await app.close();
}
