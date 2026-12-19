import { Overview } from "../overview/Overview.tsx";
import { TerminalGrid } from "../terminals/index.ts";
import { Workspace, type WorkspaceSlots } from "../workspace/Workspace.tsx";
import { LocalWorkspace } from "./LocalWorkspace.tsx";
import { createRoot } from "react-dom/client";
import type { ComponentType } from "react";
import type { Transport } from "@relay/contracts";
export type Slots = Partial<
  Record<
    "workspace" | "overview" | "terminals" | "runs" | "plans",
    ComponentType<{
      client: Transport;
      demoMode?: boolean;
      slots?: WorkspaceSlots;
    }>
  >
>;
export const slots: Slots = {
  workspace: Workspace,
  overview: Overview,
  terminals: TerminalGrid,
};
const root = createRoot(document.getElementById("root")!);
async function start() {
  const demo = new URLSearchParams(location.search).get("demo") === "1";
  const View = slots.workspace!;
  const render = (client: Transport) => (
    <View
      client={client}
      demoMode={demo}
      slots={{ overview: slots.overview, terminals: slots.terminals }}
    />
  );
  if (demo) {
    const { createWorkspaceFixtureClient } =
      await import("../workspace/fixtureHarness.ts");
    root.render(render(createWorkspaceFixtureClient()));
  } else root.render(<LocalWorkspace>{render}</LocalWorkspace>);
}
start().catch(() =>
  root.render(<main role="alert">Unable to load Relay</main>),
);
