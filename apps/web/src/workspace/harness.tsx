import { createRoot } from "react-dom/client";
import { fixtures } from "@relay/contracts";
import { fakeTransport } from "@relay/client";
import { Workspace } from "./Workspace.tsx";
import { createWorkspaceFixtureClient } from "./fixtureHarness.ts";

const mode = new URLSearchParams(location.search).get("mode");
const client =
  mode === "empty" ? fakeTransport(fixtures(0)) : createWorkspaceFixtureClient();

createRoot(document.getElementById("root")!).render(
  <Workspace client={client} demoMode={mode !== "empty"} />,
);
