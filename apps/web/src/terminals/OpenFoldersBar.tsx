import { useState } from "react";
import { Icon } from "../ui/icons.tsx";
import type { ActiveFolderAgent, OpenWorkingFolder } from "./folders.ts";

export interface OpenFoldersBarProps {
  folders: OpenWorkingFolder[];
  focusedFolder: string | null;
  focusedRoleName: string | null;
  canMoveFocused: boolean;
  busy?: boolean;
  onFocusAgent: (agent: ActiveFolderAgent) => void;
  onQuickMoveFocusedToFolder: (folderPath: string) => void;
  onOpenMoveDialog: (initialFolder?: string) => void;
}

export function OpenFoldersBar({
  folders,
  focusedFolder,
  focusedRoleName,
  canMoveFocused,
  busy = false,
  onFocusAgent,
  onQuickMoveFocusedToFolder,
  onOpenMoveDialog,
}: OpenFoldersBarProps) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  if (folders.length === 0) return null;

  const activeCount = folders.filter((f) => f.isActive).length;
  const selectedFolder =
    folders.find((f) => f.path === selectedPath) ?? null;

  return (
    <section
      className="relay-folders-bar"
      aria-label="Open working folders"
      data-testid="open-folders-bar"
    >
      <div className="relay-folders-strip">
        <span className="relay-folders-title">
          <Icon name="folder" />
          <span>Working folders</span>
          {activeCount > 0 && (
            <span
              className="relay-folders-active-count"
              title={`${activeCount} folder${activeCount === 1 ? "" : "s"} with active agents`}
            >
              {activeCount} active
            </span>
          )}
        </span>

        <div className="relay-folders-chips" role="list">
          {folders.map((folder) => {
            const isSelected = selectedPath === folder.path;
            const isFocusedHere = focusedFolder === folder.path;
            const agentSummary = folder.agents
              .map((a) => `${a.roleName} (${a.provider})`)
              .join(", ");
            const tooltip = folder.isActive
              ? `${folder.path} — Active: ${agentSummary}`
              : `${folder.path} — No active agents`;

            return (
              <button
                key={folder.path}
                type="button"
                role="listitem"
                title={tooltip}
                aria-expanded={isSelected}
                data-active={folder.isActive ? "true" : "false"}
                className={[
                  "relay-folder-chip",
                  folder.isActive ? "active" : "",
                  isFocusedHere ? "focused" : "",
                  isSelected ? "selected" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={() =>
                  setSelectedPath((prev) =>
                    prev === folder.path ? null : folder.path,
                  )
                }
              >
                <span className="relay-folder-icon-wrap">
                  <Icon name="folder" />
                  {folder.isActive && (
                    <span
                      className="relay-folder-agent-dot"
                      aria-hidden="true"
                    />
                  )}
                </span>
                <span className="relay-folder-chip-label">{folder.label}</span>
                {folder.isActive && (
                  <span className="relay-folder-chip-agents">
                    {folder.agents.length === 1
                      ? folder.agents[0]!.roleName
                      : `${folder.agents.length} agents`}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {canMoveFocused && (
          <button
            type="button"
            className="relay-folder-custom-btn"
            disabled={busy}
            title="Move focused agent to any folder"
            onClick={() => onOpenMoveDialog()}
          >
            <Icon name="folderMove" />
            <span>Move folder…</span>
          </button>
        )}
      </div>

      {selectedFolder && (
        <div
          className="relay-folder-detail"
          data-testid="open-folder-detail"
        >
          <div className="relay-folder-detail-info">
            <code title={selectedFolder.path}>{selectedFolder.path}</code>
            {selectedFolder.agents.length > 0 ? (
              <div className="relay-folder-agent-list">
                {selectedFolder.agents.map((agent) => (
                  <button
                    key={`${agent.kind}:${agent.id}`}
                    type="button"
                    className="relay-folder-agent-pill"
                    onClick={() => {
                      onFocusAgent(agent);
                      setSelectedPath(null);
                    }}
                  >
                    <span className="relay-dot working" />
                    <span>
                      {agent.roleName}
                      <small> ({agent.provider})</small>
                    </span>
                    <Icon name="jump" />
                  </button>
                ))}
              </div>
            ) : (
              <span className="muted" style={{ fontSize: 12 }}>
                No agent currently working in this folder
              </span>
            )}
          </div>

          <div className="relay-folder-detail-actions">
            {canMoveFocused && focusedFolder !== selectedFolder.path && (
              <button
                type="button"
                className="relay-primary"
                disabled={busy}
                onClick={() => {
                  setSelectedPath(null);
                  onQuickMoveFocusedToFolder(selectedFolder.path);
                }}
              >
                <Icon name="folderMove" />
                Move {focusedRoleName ?? "agent"} here
              </button>
            )}
            {canMoveFocused && (
              <button
                type="button"
                className="relay-outline"
                disabled={busy}
                onClick={() => {
                  const target = selectedFolder.path;
                  setSelectedPath(null);
                  onOpenMoveDialog(target);
                }}
              >
                Move with prompt…
              </button>
            )}
            <button
              type="button"
              className="relay-icon"
              aria-label="Close folder details"
              onClick={() => setSelectedPath(null)}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
