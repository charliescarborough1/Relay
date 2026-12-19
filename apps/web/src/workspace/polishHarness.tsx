import { createRoot } from "react-dom/client";
import { Workspace } from "./Workspace.tsx";
import { createTerminalsFixtureClient } from "../terminals/fixtureHarness.ts";
import { TerminalGrid } from "../terminals/TerminalGrid.tsx";

const client = createTerminalsFixtureClient();

createRoot(document.getElementById("root")!).render(
  <Workspace
    client={client}
    demoMode
    slots={{ terminals: TerminalGrid }}
  />,
);
