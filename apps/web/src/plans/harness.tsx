import { createRoot } from "react-dom/client";
import { Workspace } from "../workspace/Workspace.tsx";
import { createWorkspaceFixtureClient } from "../workspace/fixtureHarness.ts";

const client = createWorkspaceFixtureClient();

createRoot(document.getElementById("root")!).render(
  <Workspace client={client} demoMode />,
);
