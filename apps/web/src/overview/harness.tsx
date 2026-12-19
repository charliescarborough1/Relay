import { createRoot } from "react-dom/client";
import "../ui/theme.css";
import { Overview } from "./Overview.tsx";
import { createOverviewFixtureClient } from "./fixtureHarness.ts";

const client = createOverviewFixtureClient();

createRoot(document.getElementById("root")!).render(
  <div className="relay-shell">
    <main className="relay-main">
      <div className="relay-scroll">
        <div className="relay-content relay-wrap">
          <Overview
            client={client}
            onOpenProject={(id) => {
              document.body.dataset.openedProject = id;
            }}
          />
        </div>
      </div>
    </main>
  </div>,
);
