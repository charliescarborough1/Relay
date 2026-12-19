import { createRoot } from "react-dom/client";
import "../ui/theme.css";
import { TerminalGrid } from "./TerminalGrid.tsx";
import { createTerminalsFixtureClient } from "./fixtureHarness.ts";

const client = createTerminalsFixtureClient();

createRoot(document.getElementById("root")!).render(
  <div className="relay-shell">
    <main className="relay-main">
      <TerminalGrid
        client={client}
        demoMode
        projectId="proj-inventory"
        onOpenTarget={(t) => {
          document.body.dataset.jumpedTarget = `${t.projectId}:${t.taskId ?? ""}:${t.roleId ?? ""}`;
        }}
      />
    </main>
  </div>,
);
