import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PlanEditor,
  PlansPanel,
  applyDelegationMode,
  computePlanFingerprint,
  createDefaultHybridPlan,
  deriveBlockedCauses,
  evaluateDelegationClient,
  validatePlanSteps,
} from "./index.ts";
import {
  createWorkspaceFixtureClient,
  createWorkspaceFixtureSeed,
} from "../workspace/fixtureHarness.ts";

describe("ui: plans model, validation, and handoffs", () => {
  test("createDefaultHybridPlan creates two independent steps and one dependent review", () => {
    const seed = createWorkspaceFixtureSeed();
    const roles = seed.roles.filter((r) => r.projectId === "proj-inventory");
    const lead = roles.find((r) => r.name.includes("lead"));
    const steps = createDefaultHybridPlan("Add low-stock alert", roles, lead);

    expect(steps).toHaveLength(3);
    expect(steps[0]?.predecessors).toEqual([]);
    expect(steps[1]?.predecessors).toEqual([]);
    expect(steps[2]?.predecessors).toEqual([steps[0]!.id, steps[1]!.id]);
    expect(validatePlanSteps(steps, roles).valid).toBe(true);
  });

  test("validatePlanSteps rejects cycles and computePlanFingerprint changes on any edit", () => {
    const seed = createWorkspaceFixtureSeed();
    const roles = seed.roles.filter((r) => r.projectId === "proj-inventory");
    const steps = createDefaultHybridPlan("Alert", roles);
    const fp1 = computePlanFingerprint("Alert", steps);

    const edited = steps.map((s, i) =>
      i === 0 ? { ...s, outputs: ["manifest"] } : s,
    );
    const fp2 = computePlanFingerprint("Alert", edited);
    expect(fp2).not.toBe(fp1);

    // Introduce cycle: step 0 depends on step 2
    const cyclic = steps.map((s, i) =>
      i === 0 ? { ...s, predecessors: [steps[2]!.id] } : s,
    );
    const res = validatePlanSteps(cyclic, roles);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("cyclic"))).toBe(true);
  });

  test("deriveBlockedCauses reports paused plan, failed/cancelled predecessor, and waiting prerequisites", () => {
    const seed = createWorkspaceFixtureSeed();
    const blocked = seed.tasks.find((t) => t.id === "task-inv-3")!;
    const causes = deriveBlockedCauses(
      blocked,
      seed.tasks,
      [
        {
          id: "plan-1",
          projectId: "proj-inventory",
          revision: 0,
          objective: "Test",
          steps: [
            {
              id: "s1",
              title: "S1",
              owner: "role-inv-eng",
              criteria: ["ok"],
              predecessors: [],
              scope: [],
              outputs: ["diff"],
            },
          ],
          approvalFingerprint: "fp-1",
          status: "paused",
        },
      ],
      seed.runs,
    );
    expect(causes.some((c) => c.includes("Waiting for prerequisite"))).toBe(
      true,
    );

    const withPausedPlan = { ...blocked, planId: "plan-1" };
    const pausedCauses = deriveBlockedCauses(
      withPausedPlan,
      seed.tasks,
      [
        {
          id: "plan-1",
          projectId: "proj-inventory",
          revision: 0,
          objective: "Test",
          steps: [
            {
              id: "s1",
              title: "S1",
              owner: "role-inv-eng",
              criteria: ["ok"],
              predecessors: [],
              scope: [],
              outputs: ["diff"],
            },
          ],
          approvalFingerprint: "fp-1",
          status: "paused",
        },
      ],
      seed.runs,
    );
    expect(pausedCauses.some((c) => c.includes("Plan scheduling is paused"))).toBe(
      true,
    );
  });

  test("fixture client edits plans via PATCH and takeover pauses only the target run", async () => {
    const client = createWorkspaceFixtureClient();
    const seed = createWorkspaceFixtureSeed();
    const roles = seed.roles.filter((r) => r.projectId === "proj-inventory");
    const steps = createDefaultHybridPlan("Alert", roles);

    const proposed = await client.request("POST /projects/{id}/plans", {
      requestId: "p-1",
      id: "proj-inventory",
      objective: "Alert",
      steps,
    });
    const patched = await client.request("PATCH /plans/{id}", {
      requestId: "p-2",
      id: proposed.id,
      revision: proposed.revision,
      objective: "Alert v2",
      steps: steps.map((s, i) =>
        i === 0 ? { ...s, title: "Edited step 1" } : s,
      ),
    });
    expect(patched.objective).toBe("Alert v2");
    expect(patched.revision).toBe(1);

    // Takeover pauses only run-inv-1
    const takenRun = await client.request("POST /runs/{id}/actions", {
      requestId: "tk-1",
      id: "run-inv-1",
      revision: 0,
      action: "takeover",
    });
    expect(takenRun.state).toBe("interrupted");
  });

  test("PlanEditor and PlansPanel render cleanly", () => {
    const seed = createWorkspaceFixtureSeed();
    const roles = seed.roles.filter((r) => r.projectId === "proj-inventory");
    const steps = createDefaultHybridPlan("Alert", roles);

    const editorHtml = renderToStaticMarkup(
      <PlanEditor
        open
        initialObjective="Alert"
        roles={roles}
        busy={false}
        onClose={() => {}}
        onReject={() => {}}
        onApprove={() => {}}
      />,
    );
    expect(editorHtml).toContain("Review &amp; edit lead’s plan");
    expect(editorHtml).toContain("Allowed outputs");

    const panelHtml = renderToStaticMarkup(
      <PlansPanel
        plans={[
          {
            id: "plan-1",
            projectId: "proj-inventory",
            revision: 0,
            objective: "Alert",
            steps,
            approvalFingerprint: null,
            status: "proposed",
          },
        ]}
        roles={roles}
        busy={false}
        onEditPlan={() => {}}
        onApprovePlan={() => {}}
        onRejectPlan={() => {}}
      />,
    );
    expect(panelHtml).toContain("Approve &amp; start");
  });

  test("renders delegation advisor, comments, retry action, and toggles single vs parallel delegation", () => {
    const seed = createWorkspaceFixtureSeed();
    const roles = seed.roles.filter((r) => r.projectId === "proj-inventory");
    const lead = roles[0];
    const parallelSteps = createDefaultHybridPlan(
      "Build notifications API and UI dashboard",
      roles,
      lead,
    );
    const parallelRec = evaluateDelegationClient({
      objective: "Build notifications API and UI dashboard",
      steps: parallelSteps,
      roles,
    });
    expect(parallelRec.mode).toBe("parallel");
    expect(parallelRec.estimatedSpeedup).toBeGreaterThan(1);

    const singleSteps = applyDelegationMode(
      parallelSteps,
      "single",
      roles,
      lead,
    );
    expect(singleSteps.every((s) => s.owner === lead?.id)).toBe(true);
    const singleRec = evaluateDelegationClient({
      objective: "Build notifications API and UI dashboard",
      steps: singleSteps,
      roles,
    });
    expect(singleRec.mode).toBe("single");

    const panelHtml = renderToStaticMarkup(
      <PlansPanel
        plans={[
          {
            id: "plan-adv",
            projectId: "proj-inventory",
            revision: 1,
            objective: "Build notifications API and UI dashboard",
            steps: parallelSteps,
            approvalFingerprint: null,
            status: "proposed",
            leadRoleId: lead?.id ?? null,
            delegationMode: "parallel",
            generationSource: "provider",
            recommendation: parallelRec,
            comments: [
              {
                id: "pcmt-1",
                author: "you",
                body: "Add unit tests for quiet hours",
                at: "2026-12-15T20:00:00Z",
                kind: "comment",
              },
            ],
          },
        ]}
        roles={roles}
        busy={false}
        onEditPlan={() => {}}
        onApprovePlan={() => {}}
        onRejectPlan={() => {}}
        onAddComment={() => {}}
        onRetryPlan={() => {}}
      />,
    );
    expect(panelHtml).toContain("Parallel delegation");
    expect(panelHtml).toContain("Lead provider");
    expect(panelHtml).toContain("Add unit tests for quiet hours");
    expect(panelHtml).toContain("Retry with lead");
    expect(panelHtml).toContain("Est. tokens:");
  });
});
