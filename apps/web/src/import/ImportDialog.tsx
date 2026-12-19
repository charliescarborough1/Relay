import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Output, Transport } from "@relay/contracts";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import { createRequestId, type Project } from "../workspace/state.ts";

type ScanResult = Output<"POST /scans">;
type ScanCandidate = ScanResult["candidates"][number];

export function parseScanRoots(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

export function isCandidateAlreadyImported(
  candidate: ScanCandidate,
  existingProjects: Project[],
): boolean {
  return existingProjects.some((p) => {
    if (
      candidate.source.canonicalFolder &&
      p.source.canonicalFolder === candidate.source.canonicalFolder
    ) {
      return true;
    }
    if (
      candidate.source.repoIdentity &&
      p.source.repoIdentity === candidate.source.repoIdentity
    ) {
      return true;
    }
    return false;
  });
}

export function ImportDialog({
  open,
  client,
  existingProjects,
  onClose,
  onScanned,
  onImported,
}: {
  open: boolean;
  client: Transport;
  existingProjects: Project[];
  onClose: () => void;
  onScanned?: () => void;
  onImported: (projects: Project[]) => Promise<void> | void;
}) {
  const [rootsInput, setRootsInput] = useState("");
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generation = useRef(0);
  useEffect(() => {
    setScan(null);
    setSelectedIds([]);
    setScanning(false);
    setError(null);
    return () => {
      generation.current++;
    };
  }, [open]);

  async function handleScan(e: FormEvent) {
    e.preventDefault();
    const roots = parseScanRoots(rootsInput);
    if (roots.length === 0) {
      setError("Enter at least one local folder path to scan.");
      return;
    }
    const request = ++generation.current;
    setScanning(true);
    setError(null);
    setScan(null);
    setSelectedIds([]);
    try {
      let result = await client.request("POST /scans", {
        requestId: createRequestId("scan"),
        roots,
      });
      while (result.status === "scanning") {
        await new Promise((resolve) => setTimeout(resolve, 350));
        if (request !== generation.current) {
          await client
            .request("POST /scans/{id}/cancel", {
              id: result.id,
              requestId: createRequestId("cancel-scan"),
            })
            .catch(() => {});
          return;
        }
        result = await client.request("GET /scans/{id}", { id: result.id });
      }
      if (request !== generation.current) return;
      if (result.status !== "complete")
        throw new Error(
          result.status === "cancelled"
            ? "Scan cancelled."
            : "Scan failed. Check the selected folders.",
        );
      setScan(result);
      onScanned?.();
    } catch (err) {
      if (request === generation.current)
        setError(err instanceof Error ? err.message : "Scan failed.");
    } finally {
      if (request === generation.current) setScanning(false);
    }
  }

  function toggleCandidate(id: string) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  async function handleImport() {
    if (!scan || selectedIds.length === 0) return;
    setImporting(true);
    setError(null);
    try {
      const imported = await client.request("POST /imports", {
        requestId: createRequestId("import"),
        scanId: scan.id,
        candidateIds: selectedIds,
      });
      await onImported(imported);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed.");
    } finally {
      setImporting(false);
    }
  }

  return (
    <Dialog open={open} title="Find projects" onClose={onClose}>
      {scanning && (
        <button type="button" onClick={onClose}>
          Cancel scan
        </button>
      )}
      <form onSubmit={handleScan}>
        <label>
          Parent folders to scan
          <textarea
            rows={2}
            required
            value={rootsInput}
            disabled={scanning || importing}
            onChange={(e) => {
              setRootsInput(e.target.value);
              setScan(null);
              setSelectedIds([]);
            }}
            placeholder="/Users/you/Projects"
          />
        </label>
        <p className="muted">
          Relay reads local folder metadata only. No repositories are cloned,
          fetched, or executed.
        </p>

        {error && (
          <div className="relay-notice error" role="alert">
            <Icon name="question" />
            <div>{error}</div>
          </div>
        )}

        <div className="relay-actions">
          <button
            type="submit"
            className="relay-outline"
            disabled={scanning || importing}
          >
            <Icon name="search" />
            {scanning ? "Scanning…" : "Preview candidates"}
          </button>
        </div>
      </form>

      {scan && (
        <div style={{ marginTop: 18 }}>
          <h3>
            Candidates{" "}
            <span className="relay-counter">{scan.candidates.length}</span>
          </h3>
          {scan.candidates.length === 0 ? (
            <p className="relay-empty">
              No repositories or project folders found under the selected roots.
            </p>
          ) : (
            <div className="relay-list">
              {scan.candidates.map((c) => {
                const already = isCandidateAlreadyImported(c, existingProjects);
                const checked = selectedIds.includes(c.id);
                return (
                  <label
                    key={c.id}
                    className="relay-row"
                    style={{
                      marginTop: 0,
                      cursor: already ? "default" : "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      style={{ width: "auto", marginTop: 0 }}
                      checked={checked}
                      disabled={already || importing}
                      onChange={() => toggleCandidate(c.id)}
                    />
                    <span className="relay-grow">
                      {c.name}
                      <small style={{ display: "block" }}>
                        {c.source.canonicalFolder ?? c.source.url ?? "Folder"} ·{" "}
                        {c.source.kind}
                        {already ? " · Already in Relay" : ""}
                      </small>
                    </span>
                  </label>
                );
              })}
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
            <button
              type="button"
              className="relay-primary"
              disabled={importing || selectedIds.length === 0}
              onClick={() => void handleImport()}
            >
              {importing
                ? "Importing…"
                : `Import selected (${selectedIds.length})`}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
