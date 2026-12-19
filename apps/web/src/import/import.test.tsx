import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ImportDialog,
  LinkProjectDialog,
  RelinkDialog,
  isCandidateAlreadyImported,
  parseScanRoots,
} from "./index.ts";
import {
  createOverviewFixtureClient,
  createOverviewFixtureSeed,
} from "../overview/fixtureHarness.ts";

describe("ui: import helpers and dialogs", () => {
  test("parseScanRoots deduplicates and trims newline/comma-separated paths", () => {
    expect(
      parseScanRoots(" /synthetic/a , /synthetic/b \n /synthetic/a \n "),
    ).toEqual(["/synthetic/a", "/synthetic/b"]);
  });

  test("isCandidateAlreadyImported detects matching canonicalFolder or repoIdentity", () => {
    const seed = createOverviewFixtureSeed();
    expect(
      isCandidateAlreadyImported(
        {
          id: "c1",
          name: "Inventory App",
          source: {
            kind: "git",
            canonicalFolder: "/synthetic/inventory-app",
            repoIdentity: "synthetic/inventory-app",
            available: true,
          },
        },
        seed.projects,
      ),
    ).toBe(true);

    expect(
      isCandidateAlreadyImported(
        {
          id: "c2",
          name: "New App",
          source: {
            kind: "folder",
            canonicalFolder: "/synthetic/new-app",
            repoIdentity: null,
            available: true,
          },
        },
        seed.projects,
      ),
    ).toBe(false);
  });

  test("scan preview and explicit import adds only selected candidates", async () => {
    const client = createOverviewFixtureClient();
    const scan = await client.request("POST /scans", {
      requestId: "s-1",
      roots: ["/synthetic/workspace"],
    });
    expect(scan.candidates.map((c) => c.id)).toEqual([
      "cand-checkout",
      "cand-admin",
      "cand-existing",
    ]);

    const imported = await client.request("POST /imports", {
      requestId: "i-1",
      scanId: scan.id,
      candidateIds: ["cand-checkout", "cand-existing"],
    });
    expect(imported).toHaveLength(1);
    expect(imported[0]?.name).toBe("Checkout Service");
  });

  test("renders ImportDialog, LinkProjectDialog, and RelinkDialog", () => {
    const client = createOverviewFixtureClient();
    const seed = createOverviewFixtureSeed();
    const unavailable = seed.projects.find((p) => !p.source.available)!;

    const importHtml = renderToStaticMarkup(
      <ImportDialog
        open
        client={client}
        existingProjects={seed.projects}
        onClose={() => {}}
        onImported={() => {}}
      />,
    );
    expect(importHtml).toContain("Find projects");
    expect(importHtml).toContain("Preview candidates");

    const linkHtml = renderToStaticMarkup(
      <LinkProjectDialog
        open
        client={client}
        onClose={() => {}}
        onCreated={() => {}}
      />,
    );
    expect(linkHtml).toContain("Add project");
    expect(linkHtml).toContain("Link local folder");

    const relinkHtml = renderToStaticMarkup(
      <RelinkDialog
        open
        project={unavailable}
        client={client}
        onClose={() => {}}
        onRelinked={() => {}}
      />,
    );
    expect(relinkHtml).toContain(`Relink ${unavailable.name}`);
    expect(relinkHtml).toContain("History, tasks, and notes are preserved");
  });
});
