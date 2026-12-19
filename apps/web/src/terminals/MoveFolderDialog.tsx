import { useEffect, useState, type FormEvent } from "react";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import {
  formatFolderShort,
  normalizeFolderPath,
  parentFolderPath,
  type OpenWorkingFolder,
} from "./folders.ts";

export interface MoveFolderDialogProps {
  open: boolean;
  roleName: string;
  provider?: string;
  currentFolder: string | null;
  hasActiveSession: boolean;
  openFolders: OpenWorkingFolder[];
  busy?: boolean;
  initialTargetFolder?: string;
  onClose: () => void;
  onConfirm: (targetFolder: string, handoffPrompt: string) => Promise<void> | void;
}

export function MoveFolderDialog({
  open,
  roleName,
  provider,
  currentFolder,
  hasActiveSession,
  openFolders,
  busy = false,
  initialTargetFolder,
  onClose,
  onConfirm,
}: MoveFolderDialogProps) {
  const [targetFolder, setTargetFolder] = useState("");
  const [handoffPrompt, setHandoffPrompt] = useState("");

  useEffect(() => {
    if (open) {
      setTargetFolder(initialTargetFolder ?? currentFolder ?? "");
      setHandoffPrompt("");
    }
  }, [open, initialTargetFolder, currentFolder]);

  const normalizedTarget = normalizeFolderPath(targetFolder);
  const canGoUp =
    Boolean(normalizedTarget) &&
    parentFolderPath(normalizedTarget) !== normalizedTarget;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!normalizedTarget || busy) return;
    await onConfirm(normalizedTarget, handoffPrompt.trim());
  }

  return (
    <Dialog
      open={open}
      title={
        hasActiveSession
          ? `Move ${roleName} to another folder`
          : `Start ${roleName} in folder`
      }
      onClose={onClose}
    >
      <form className="relay-move-folder-form" onSubmit={(e) => void handleSubmit(e)}>
        <p className="muted" style={{ marginTop: 8, fontSize: 13 }}>
          {hasActiveSession
            ? `Interactive CLIs (${provider || "terminal"}) lock their working folder at launch. Moving restarts ${roleName} cleanly in the new folder.`
            : `Choose the working folder where ${roleName}${provider ? ` (${provider})` : ""} should launch.`}
        </p>

        {currentFolder && (
          <div className="relay-move-current">
            <Icon name="folder" />
            <span className="muted">Current:</span>
            <code className="relay-ellipsis" title={currentFolder}>
              {currentFolder}
            </code>
          </div>
        )}

        <label className="relay-move-label">
          <span>Target working folder</span>
          <div className="relay-move-path-row">
            <input
              type="text"
              className="relay-field relay-grow"
              aria-label="Target working folder"
              placeholder="~/developer/my-project or /absolute/path"
              value={targetFolder}
              disabled={busy}
              required
              onChange={(e) => setTargetFolder(e.target.value)}
            />
            <button
              type="button"
              className="relay-outline"
              disabled={busy || !canGoUp}
              title="Go to parent folder"
              onClick={() => setTargetFolder(parentFolderPath(normalizedTarget))}
            >
              Up ..
            </button>
          </div>
        </label>

        {openFolders.length > 0 && (
          <div className="relay-move-quicklist">
            <div className="relay-move-quickhead">
              <span>Quick pick open &amp; project folders</span>
            </div>
            <div className="relay-move-quickitems" role="list">
              {openFolders.map((folder) => {
                const selected = normalizeFolderPath(targetFolder) === folder.path;
                return (
                  <button
                    key={folder.path}
                    type="button"
                    role="listitem"
                    className={
                      selected
                        ? "relay-move-quickitem selected"
                        : "relay-move-quickitem"
                    }
                    disabled={busy}
                    onClick={() => setTargetFolder(folder.path)}
                  >
                    <span className="relay-folder-icon-wrap">
                      <Icon name="folder" />
                      {folder.isActive && (
                        <span
                          className="relay-folder-agent-dot"
                          title={`${folder.agents.length} active agent${folder.agents.length === 1 ? "" : "s"}`}
                        />
                      )}
                    </span>
                    <span className="relay-move-quicktext relay-grow">
                      <strong>{folder.label}</strong>
                      <small title={folder.path}>
                        {formatFolderShort(folder.path)}
                      </small>
                    </span>
                    {folder.isActive && (
                      <span className="relay-folder-active-tag">
                        {folder.agents.map((a) => a.roleName).join(", ")}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <label className="relay-move-label">
          <span>Handoff prompt (optional)</span>
          <textarea
            className="relay-field"
            aria-label="Handoff prompt"
            rows={3}
            disabled={busy}
            placeholder="Paste a prompt from Claude or another agent — it will be ready to send as soon as this agent opens in the new folder."
            value={handoffPrompt}
            onChange={(e) => setHandoffPrompt(e.target.value)}
          />
        </label>

        <div className="relay-actions" style={{ justifyContent: "flex-end", marginTop: 14 }}>
          <button
            type="button"
            className="relay-outline"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="relay-primary"
            disabled={busy || !normalizedTarget}
          >
            <Icon name="folderMove" />
            {busy
              ? "Moving…"
              : hasActiveSession
                ? "Move & restart here"
                : "Start in this folder"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
