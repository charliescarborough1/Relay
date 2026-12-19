import { useEffect, useState, type FormEvent } from "react";
import type { Transport } from "@relay/contracts";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import { createRequestId, type Project } from "../workspace/state.ts";

export function LinkProjectDialog({
  open,
  client,
  onClose,
  onCreated,
}: {
  open: boolean;
  client: Transport;
  onClose: () => void;
  onCreated: (project: Project) => Promise<void> | void;
}) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"folder" | "manual">("folder");
  const [folderPath, setFolderPath] = useState("");
  const [manualUrl, setManualUrl] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
  }, [open]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) return;
    setBusy(true);
    setError(null);
    try {
      const source =
        mode === "folder"
          ? {
              kind: "folder" as const,
              canonicalFolder: folderPath.trim(),
              repoIdentity: null,
              available: true,
            }
          : {
              kind: manualUrl.trim()
                ? ("bookmark" as const)
                : ("manual" as const),
              canonicalFolder: null,
              repoIdentity: null,
              url: manualUrl.trim() || undefined,
              available: true,
            };

      let created = await client.request("POST /projects", {
        requestId: createRequestId("proj-create"),
        name: trimmedName,
        source,
      });

      if (note.trim()) {
        created = await client.request("PATCH /projects/{id}", {
          requestId: createRequestId("proj-note"),
          id: created.id,
          revision: created.revision,
          changes: { manualNote: note.trim() },
        });
      }

      setName("");
      setFolderPath("");
      setManualUrl("");
      setNote("");
      await onCreated(created);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not create project.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} title="Add project" onClose={onClose}>
      <form onSubmit={handleSubmit}>
        <label>
          Project type
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as "folder" | "manual")}
          >
            <option value="folder">Link local folder</option>
            <option value="manual">Manual project (no local folder)</option>
          </select>
        </label>

        <label>
          Project name
          <input
            required
            maxLength={60}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Inventory App"
          />
        </label>

        {mode === "folder" ? (
          <label>
            Folder path
            <input
              required
              value={folderPath}
              onChange={(e) => setFolderPath(e.target.value)}
              placeholder="/Users/you/Projects/inventory-app"
            />
          </label>
        ) : (
          <label>
            Reference URL (optional)
            <input
              type="url"
              value={manualUrl}
              onChange={(e) => setManualUrl(e.target.value)}
              placeholder="https://relay.local/manual"
            />
          </label>
        )}

        <label>
          Where you left off (optional)
          <textarea
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Next step or current blocker…"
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
            {busy ? "Creating…" : "Create project"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
