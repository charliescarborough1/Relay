import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { snapshot } from "@relay/contracts";
import {
  Overview,
  STATUS_ORDER,
  buildProjectSummaries,
  createOverviewFixtureClient,
  createOverviewFixtureSeed,
  deriveProjectStatus,
  formatLastWorkLabel,
} from "./index.ts";

describe("ui: overview model and rendering", () => {
  test("deriveProjectStatus follows status priority and excludes cancelled tasks", () => {
    const seed = createOverviewFixtureSeed();
    const inv = seed.projects.find((p) => p.id === "proj-inventory")!;
    expect(deriveProjectStatus(inv, seed.tasks, seed.decisions)).toBe(
      "Needs input",
    );

    const noDecs = seed.decisions.map((d) => ({
      ...d,
      response: "grant" as const,
      resolvingEvent: 11,
    }));
    expect(deriveProjectStatus(inv, seed.tasks, noDecs)).toBe("In progress");

    const emptyProj = seed.projects.find((p) => p.id === "proj-home")!;
    expect(deriveProjectStatus(emptyProj, seed.tasks, seed.decisions)).toBe(
      "No tasks",
    );

    // Cancelled tasks are excluded from denominator and status
    const withCancelled = snapshot.parse({
      ...seed,
      tasks: [
        ...seed.tasks,
        {
          id: "task-home-1",
          projectId: "proj-home",
          planId: null,
          revision: 0,
          owner: "you",
          title: "Cancelled item",
          criteria: ["Done"],
          predecessors: [],
          scope: [],
          outputs: ["out"],
          status: "cancelled",
          execution: "manual",
          currentAttemptId: null,
        },
      ],
    });
    const homeSummary = buildProjectSummaries(withCancelled, "", "").find(
      (s) => s.project.id === "proj-home",
    )!;
    expect(homeSummary.status).toBe("No tasks");
    expect(homeSummary.total).toBe(0);
  });

  test("buildProjectSummaries sorts by status priority, finds by task name, and preserves unavailable history", () => {
    const seed = createOverviewFixtureSeed();
    const all = buildProjectSummaries(seed, "", "");
    expect(all.map((s) => s.status)).toEqual(
      [...all]
        .sort(
          (a, b) =>
            STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status),
        )
        .map((s) => s.status),
    );

    // Find by task name
    const byTask = buildProjectSummaries(seed, "Sunday forecasts", "");
    expect(byTask).toHaveLength(1);
    expect(byTask[0]?.project.id).toBe("proj-forecast");

    // Unavailable project retains history and marks unavailable
    const beat = all.find((s) => s.project.id === "proj-beat")!;
    expect(beat.unavailable).toBe(true);
    expect(beat.lastWorkLabel).toBe("No work recorded");
  });

  test("formatLastWorkLabel distinguishes real work from scans", () => {
    const seed = createOverviewFixtureSeed();
    const inv = seed.projects.find((p) => p.id === "proj-inventory")!;
    expect(formatLastWorkLabel(inv)).toBe("Work rev #10");
    expect(formatLastWorkLabel(inv, "2026-12-14T05:00:00Z")).toBe(
      "Work 2026-12-14",
    );
    const beat = seed.projects.find((p) => p.id === "proj-beat")!;
    expect(formatLastWorkLabel(beat)).toBe("No work recorded");
  });

  test("Overview renders initial loading markup safely", () => {
    const client = createOverviewFixtureClient();
    const html = renderToStaticMarkup(<Overview client={client} />);
    expect(html).toContain("All projects");
    expect(html).toContain("Find projects");
  });
});

test("waiting, review, expired decisions and paused plans follow the store's priority", () => {
  const seed = createOverviewFixtureSeed();
  const project = seed.projects[0]!;
  const task = seed.tasks[0]!;
  for (const status of ["waiting", "review"] as const) {
    expect(deriveProjectStatus(project, [{ ...task, status }], [])).toBe(
      "Needs input",
    );
  }
  expect(
    deriveProjectStatus(
      project,
      [],
      [{ ...seed.decisions[0]!, expiresAt: "2000-01-01T00:00:00Z" }],
    ),
  ).toBe("No tasks");
  expect(
    deriveProjectStatus(
      project,
      [],
      [],
      [
        {
          id: "paused",
          projectId: project.id,
          revision: 1,
          objective: "Review changes",
          steps: [task],
          status: "paused",
          approvalFingerprint: null,
        },
      ],
    ),
  ).toBe("Paused");
});
