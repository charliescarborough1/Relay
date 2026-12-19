import { useEffect, useState } from "react";
import type { Transport } from "@relay/contracts";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import { createRequestId, type Project } from "../workspace/state.ts";

export function DeleteProjectDialog({
  open,
  project,
  client,
  onClose,
  onDeleted,
}: {
  open: boolean;
  project: Project | null;
  client: Transport;
  onClose: () => void;
  onDeleted: (projectId: string) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setBusy(false);
  }, [open, project?.id]);

  if (!project) return null;

  async function handleConfirm() {
    if (!project) return;
    setBusy(true);
    setError(null);
    try {
      await client.request("DELETE /projects/{id}", {
        requestId: createRequestId("proj-del"),
        id: project.id,
        revision: project.revision,
      });
      await onDeleted(project.id);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not delete project.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      title={`Delete ${project.name}?`}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <p>
        This removes <strong>{project.name}</strong> from Relay along with its
        tasks, roles, plans, and activity history.
      </p>
      {project.source.canonicalFolder && (
        <p className="muted" style={{ marginTop: 8 }}>
          Your local folder at <code>{project.source.canonicalFolder}</code>{" "}
          will not be modified or deleted.
        </p>
      )}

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
          disabled={busy}
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          type="button"
          className="relay-danger"
          disabled={busy}
          onClick={() => void handleConfirm()}
        >
          {busy ? "Deleting…" : "Delete project"}
        </button>
      </div>
    </Dialog>
  );
}
