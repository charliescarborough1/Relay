import { useEffect, useState, type FormEvent } from "react";
import type { Transport } from "@relay/contracts";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import { createRequestId, type Project } from "../workspace/state.ts";

export function RelinkDialog({
  open,
  project,
  client,
  onClose,
  onRelinked,
}: {
  open: boolean;
  project: Project | null;
  client: Transport;
  onClose: () => void;
  onRelinked: (project: Project) => Promise<void> | void;
}) {
  const [folderPath, setFolderPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !project) return;
    setFolderPath(project.source.canonicalFolder ?? "");
    setError(null);
  }, [open, project]);

  if (!project) return null;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!project) return;
    const trimmed = folderPath.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      const nextSource =
        project.source.kind === "git"
          ? {
              kind: "git" as const,
              canonicalFolder: trimmed,
              repoIdentity: project.source.repoIdentity ?? trimmed,
              available: true,
            }
          : {
              kind: "folder" as const,
              canonicalFolder: trimmed,
              repoIdentity: null,
              available: true,
            };

      const updated = await client.request("PATCH /projects/{id}", {
        requestId: createRequestId("relink"),
        id: project.id,
        revision: project.revision,
        changes: {
          source: nextSource,
        },
      });
      await onRelinked(updated);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not relink folder.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} title={`Relink ${project.name}`} onClose={onClose}>
      <form onSubmit={handleSubmit}>
        <p className="muted">
          The previous location was unavailable. History, tasks, and notes are
          preserved.
        </p>
        <label>
          Updated folder path
          <input
            required
            value={folderPath}
            onChange={(e) => setFolderPath(e.target.value)}
            placeholder="/Users/you/Projects/moved-folder"
          />
        </label>

        {error && (
          <div
            className="relay-notice error"
            role="alert"
            style={{ marginTop: 12 }}
          >
            <Icon name="question" />
            <div>{error}</div>
          </div>
        )}

        <div className="relay-actions">
          <button
            type="button"
            className="relay-outline relay-push"
            onClick={onClose}
          >
            Cancel
          </button>
          <button type="submit" className="relay-primary" disabled={busy}>
            {busy ? "Relinking…" : "Relink folder"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
