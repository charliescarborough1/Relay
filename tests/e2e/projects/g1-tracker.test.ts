import { expect, test } from "vitest";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { snapshot } from "@relay/contracts";
import { createLocalServer } from "../../../apps/server/src/bootstrap/local.ts";
import {
  createDirtyGitRepo,
  createDuplicatePath,
} from "../../fixtures/workspaces.ts";
import { launchOfflineChrome, openIsolatedPage } from "../harness/browser.ts";

test("qa: G1 imports two repositories and recovers offline project work", async () => {
  const temp = await mkdtemp(join(tmpdir(), "relay-g1-"));
  const first = createDirtyGitRepo();
  const second = createDuplicatePath();
  const browser = await launchOfflineChrome();
  const db = join(temp, "tracker.sqlite");
  async function visit(
    run: (page: Awaited<ReturnType<typeof openIsolatedPage>>) => Promise<void>,
  ) {
    const { app, issueCode } = await createLocalServer(db);
    try {
      const url = await app.listen({ host: "127.0.0.1", port: 0 });
      const page = await openIsolatedPage(
        browser,
        { label: "desktop", width: 1440, height: 900 },
        [url],
      );
      try {
        page.setDefaultTimeout(10000);
        await page.goto(url);
        await page.getByLabel("Pairing code").fill(issueCode());
        await page.getByRole("button", { name: "Pair browser" }).click();
        await run(page);
      } finally {
        await page.context().close();
      }
    } finally {
      await app.close();
    }
  }
  const title = basename(first.repoPath);
  let moved: string;
  try {
    await visit(async (page) => {
      const dialog = page.getByRole("dialog");
      const all = page.getByRole("button", { name: "All projects" });
      await all.click();
      await page.getByRole("button", { name: "Find projects" }).click();
      await dialog
        .getByLabel("Parent folders to scan")
        .fill([first.repoPath, second.canonicalPath].join("\n"));
      await dialog.getByRole("button", { name: "Preview candidates" }).click();
      await dialog.getByRole("checkbox", { name: new RegExp(title) }).check();
      await dialog
        .getByRole("checkbox", {
          name: new RegExp(basename(second.canonicalPath)),
        })
        .check();
      await dialog.getByRole("button", { name: "Import selected (2)" }).click();
      await dialog.waitFor({ state: "hidden" });
      moved = join(first.tempRoot, "moved");
      await rename(first.repoPath, moved);
      await page.getByRole("button", { name: "Relink " + title }).click();
      await dialog.getByLabel("Updated folder path").fill(moved);
      await dialog.getByRole("button", { name: "Relink folder" }).click();
      await dialog.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Add project" }).click();
      await dialog.getByLabel("Project type").selectOption("manual");
      await dialog.getByLabel("Project name").fill("Manual tracker");
      await dialog
        .getByLabel("Where you left off (optional)")
        .fill("Resume fixture review");
      await dialog.getByRole("button", { name: "Create project" }).click();
      await page.getByRole("heading", { name: "Manual tracker" }).waitFor();
      await page.getByRole("tab", { name: /Team/ }).click();
      await page.getByRole("button", { name: "Add role" }).click();
      await dialog.getByLabel("Role", { exact: true }).fill("Reviewer");
      await dialog
        .getByLabel("Provider", { exact: true })
        .selectOption("manual");
      await dialog.getByRole("button", { name: "Save role" }).click();
      await dialog.waitFor({ state: "hidden" });
      await page.getByRole("tab", { name: "Work" }).click();
      await page.getByRole("button", { name: "New task" }).click();
      await dialog
        .getByLabel("Task", { exact: true })
        .fill("Check recovery notes");
      await dialog.getByLabel("Assign to").selectOption({ label: "Reviewer" });
      await dialog.getByRole("button", { name: "Create task" }).click();
      await dialog.getByRole("button", { name: "Take over" }).click();
      await expect
        .poll(() => dialog.getByLabel("Assigned to").inputValue(), {
          timeout: 5000,
        })
        .toBe("you");
      await dialog.getByRole("button", { name: "Close" }).click();
      await all.click();
      await page
        .getByLabel("Search projects and tasks")
        .fill("Check recovery notes");
      await page.getByLabel("Filter by status").selectOption("Queued");
      await page
        .locator("button.relay-mainrow", { hasText: "Manual tracker" })
        .waitFor();
      expect(await page.locator("button.relay-mainrow").count()).toBe(1);
    });
    await visit(async (page) => {
      await page.getByRole("button", { name: "All projects" }).click();
      await page.getByText("Resume fixture review", { exact: true }).waitFor();
      if (process.env.RELAY_G1_SCREENSHOT) {
        await page.screenshot({
          path: process.env.RELAY_G1_SCREENSHOT,
          animations: "disabled",
        });
      }
      const state = snapshot.parse(
        await page.evaluate(async () =>
          (await fetch("/api/v1/snapshot")).json(),
        ),
      );
      expect(state.projects.map((p) => p.name)).toEqual([
        title,
        basename(second.canonicalPath),
        "Manual tracker",
      ]);
      expect(state.projects[0]!.source.canonicalFolder).toBe(moved);
      expect(state.projects[2]!.source.kind).toBe("manual");
      expect(state.tasks).toMatchObject([
        { title: "Check recovery notes", owner: "you" },
      ]);
    });
  } finally {
    await browser.close();
    first.cleanup();
    second.cleanup();
    await rm(temp, { recursive: true, force: true });
  }
}, 60000);
