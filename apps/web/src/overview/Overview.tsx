import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from "react";
import type { Snapshot, Transport } from "@relay/contracts";
import "./overview.css";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import {
  DeleteProjectDialog,
  ImportDialog,
  LinkProjectDialog,
  RelinkDialog,
} from "../import/index.ts";
import {
  createRequestId,
  projectIcon,
  type Project,
} from "../workspace/state.ts";
import { getProjectActiveAgents } from "../terminals/folders.ts";
import { STATUS_META, STATUS_ORDER, buildProjectSummaries } from "./model.ts";

export interface OverviewProps {
  client: Transport;
  onOpenProject?: (projectId: string) => void;
  onOpenTerminals?: (projectId: string) => void;
  onProjectDeleted?: (projectId: string) => void;
}

export function Overview({
  client,
  onOpenProject,
  onOpenTerminals,
  onProjectDeleted,
}: OverviewProps) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [lastWorkDates, setLastWorkDates] = useState<Record<string, string>>(
    {},
  );
  const [lastScanAt, setLastScanAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("");

  const [importOpen, setImportOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [relinkTarget, setRelinkTarget] = useState<Project | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  const [noteTarget, setNoteTarget] = useState<Project | null>(null);
  const [noteName, setNoteName] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);

  const refresh = useCallback(async () => {
    const next = await client.request("GET /snapshot", {});
    setSnap(next);
    return next;
  }, [client]);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | null = null;

    (async () => {
      try {
        const initial = await refresh();
        if (!active) return;

        // Seed known work timestamps from task messages (never from scans)
        const initialDates: Record<string, string> = {};
        for (const m of initial.messages) {
          const task = initial.tasks.find((t) => t.id === m.taskId);
          if (!task) continue;
          const prev = initialDates[task.projectId];
          if (!prev || m.at > prev) initialDates[task.projectId] = m.at;
        }
        setLastWorkDates(initialDates);
        setLoading(false);

        unsubscribe = client.subscribe(initial.cursor, (evt) => {
          if (!active) return;
          if (
            evt.type === "task.changed" ||
            evt.type === "run.changed" ||
            evt.type === "attempt.changed" ||
            evt.type === "decision.resolved" ||
            evt.type === "message.changed" ||
            evt.type === "plan.changed"
          ) {
            setLastWorkDates((prev) => ({
              ...prev,
              [evt.projectId]: evt.at,
            }));
          }
          void refresh().catch(() => {});
        });
      } catch (err) {
        if (!active) return;
        setError(
          err instanceof Error ? err.message : "Unable to load projects.",
        );
        setLoading(false);
      }
    })();

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [client, refresh]);

  const summaries = useMemo(() => {
    if (!snap) return [];
    return buildProjectSummaries(snap, query, statusFilter, lastWorkDates);
  }, [snap, query, statusFilter, lastWorkDates]);

  function openNoteModal(project: Project) {
    setNoteTarget(project);
    setNoteName(project.name);
    setNoteDraft(project.manualNote);
  }

  async function handleSaveNote(e: FormEvent) {
    e.preventDefault();
    if (!noteTarget) return;
    const trimmedName = noteName.trim();
    if (!trimmedName) return;
    setSavingNote(true);
    setError(null);
    try {
      await client.request("PATCH /projects/{id}", {
        requestId: createRequestId("proj-note"),
        id: noteTarget.id,
        revision: noteTarget.revision,
        changes: {
          name: trimmedName,
          manualNote: noteDraft.trim(),
        },
      });
      await refresh();
      setNoteTarget(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not save project note.",
      );
    } finally {
      setSavingNote(false);
    }
  }

  return (
    <div>
      <div className="relay-heading">
        <h1>All projects</h1>
        <div className="relay-actions">
          <button
            type="button"
            className="relay-outline"
            onClick={() => setImportOpen(true)}
          >
            <Icon name="search" />
            Find projects
          </button>
          <button
            type="button"
            className="relay-outline"
            onClick={() => setLinkOpen(true)}
          >
            <Icon name="plus" />
            Add project
          </button>
        </div>
      </div>

      {error && (
        <div className="relay-notice error" role="alert">
          <Icon name="question" />
          <div className="relay-grow">{error}</div>
          <button
            type="button"
            className="relay-icon"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      <div className="relay-overhead">
        <label className="relay-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label="Search projects and tasks"
            placeholder="Search projects, notes, paths, and tasks"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>

        <select
          className="relay-field"
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="">All statuses</option>
          {STATUS_ORDER.map((status) => (
            <option key={status} value={status}>
              {status}
            </option>
          ))}
        </select>
      </div>

      {lastScanAt && (
        <p className="muted" style={{ marginBottom: 12 }}>
          Last folder scan: {lastScanAt.slice(0, 10)} (scans do not alter
          project work dates)
        </p>
      )}

      {loading ? (
        <p className="relay-empty">Loading projects…</p>
      ) : summaries.length === 0 ? (
        <p className="relay-empty">
          {(snap?.projects.length ?? 0) === 0
            ? "No projects yet. Find existing folders or add a project to get started."
            : "No projects match these filters."}
        </p>
      ) : (
        <div>
          {summaries.map(
            ({
              project,
              status,
              done,
              total,
              percent,
              subtitle,
              lastWorkLabel,
              unavailable,
            }) => {
              const meta = STATUS_META[status];
              const activeAgents = getProjectActiveAgents(snap, project.id);
              const activeSummary = activeAgents
                .map((a) => `${a.roleName} (${a.provider})`)
                .join(", ");
              return (
                <div key={project.id} className="relay-summary">
                  <button
                    type="button"
                    className="relay-mainrow"
                    onClick={() => {
                      if (onOpenProject) onOpenProject(project.id);
                      else openNoteModal(project);
                    }}
                  >
                    <span
                      className="relay-badge relay-folder-icon-wrap"
                      title={
                        activeAgents.length > 0
                          ? `Active agents in folder: ${activeSummary}`
                          : undefined
                      }
                    >
                      <Icon name={projectIcon(project)} />
                      {activeAgents.length > 0 && (
                        <span
                          className="relay-folder-agent-dot"
                          aria-hidden="true"
                        />
                      )}
                    </span>

                    <span className="relay-pname relay-ellipsis">
                      <span className="relay-name relay-ellipsis">
                        <span className="relay-ellipsis">{project.name}</span>
                        {activeAgents.length > 0 && (
                          <span
                            className="relay-agent-active-pill"
                            title={`Active in folder: ${activeSummary}`}
                          >
                            <Icon name="term" />
                            {activeAgents.length === 1
                              ? activeAgents[0]!.roleName
                              : `${activeAgents.length} agents`}
                          </span>
                        )}
                        {unavailable && (
                          <span className="relay-unavailable-pill">
                            Folder unavailable
                          </span>
                        )}
                      </span>
                      <small className="relay-ellipsis" title={subtitle}>
                        {subtitle}
                      </small>
                      <small className="muted">
                        {lastWorkLabel}
                        {project.source.canonicalFolder
                          ? ` · ${project.source.canonicalFolder}`
                          : project.source.url
                            ? ` · ${project.source.url}`
                            : ""}
                      </small>
                    </span>

                    <span className={`relay-status ${meta.tone}`}>
                      <Icon name={meta.icon} />
                      {status}
                    </span>

                    <span className="relay-metric">
                      <small>
                        {done}/{total} done
                      </small>
                      <span className="relay-progress">
                        <i
                          className={total > 0 && done === total ? "full" : ""}
                          style={{ width: `${percent}%` }}
                        />
                      </span>
                    </span>
                  </button>

                  {project.source.canonicalFolder && (
                    <button
                      type="button"
                      className="relay-outline"
                      aria-label={`Relink ${project.name}`}
                      onClick={() => setRelinkTarget(project)}
                    >
                      Relink
                    </button>
                  )}

                  <button
                    type="button"
                    className="relay-icon"
                    title="Edit next-step note"
                    aria-label={`Edit ${project.name} note`}
                    onClick={() => openNoteModal(project)}
                  >
                    <Icon name="edit" />
                  </button>

                  {onOpenTerminals && (
                    <button
                      type="button"
                      className="relay-icon"
                      title="Open terminals"
                      aria-label={`Open ${project.name} terminals`}
                      onClick={() => onOpenTerminals(project.id)}
                    >
                      <Icon name="term" />
                    </button>
                  )}

                  <button
                    type="button"
                    className="relay-icon"
                    title="Delete project"
                    aria-label={`Delete ${project.name}`}
                    onClick={() => setDeleteTarget(project)}
                  >
                    <Icon name="trash" />
                  </button>
                </div>
              );
            },
          )}
        </div>
      )}

      <ImportDialog
        open={importOpen}
        client={client}
        existingProjects={snap?.projects ?? []}
        onClose={() => setImportOpen(false)}
        onScanned={() => setLastScanAt(new Date().toISOString())}
        onImported={async () => {
          await refresh();
        }}
      />

      <LinkProjectDialog
        open={linkOpen}
        client={client}
        onClose={() => setLinkOpen(false)}
        onCreated={async (created) => {
          await refresh();
          onOpenProject?.(created.id);
        }}
      />

      <RelinkDialog
        open={Boolean(relinkTarget)}
        project={relinkTarget}
        client={client}
        onClose={() => setRelinkTarget(null)}
        onRelinked={async () => {
          await refresh();
        }}
      />

      <DeleteProjectDialog
        open={Boolean(deleteTarget)}
        project={deleteTarget}
        client={client}
        onClose={() => setDeleteTarget(null)}
        onDeleted={async (deletedId) => {
          await refresh();
          onProjectDeleted?.(deletedId);
        }}
      />

      <Dialog
        open={Boolean(noteTarget)}
        title="Project note & details"
        onClose={() => setNoteTarget(null)}
      >
        {noteTarget && (
          <form onSubmit={handleSaveNote}>
            <label>
              Project name
              <input
                required
                maxLength={60}
                value={noteName}
                onChange={(e) => setNoteName(e.target.value)}
              />
            </label>
            <label>
              Location
              <input
                readOnly
                value={
                  noteTarget.source.canonicalFolder ??
                  noteTarget.source.url ??
                  "Manual project"
                }
              />
            </label>
            <label>
              Where you left off
              <textarea
                rows={3}
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                placeholder="Next step or current blocker…"
              />
            </label>
            <div className="relay-actions">
              <button
                type="button"
                className="relay-danger-outline"
                disabled={savingNote}
                onClick={() => {
                  const target = noteTarget;
                  setNoteTarget(null);
                  setDeleteTarget(target);
                }}
              >
                Delete project
              </button>
              <button
                type="button"
                className="relay-outline relay-push"
                onClick={() => setNoteTarget(null)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="relay-primary"
                disabled={savingNote}
              >
                {savingNote ? "Saving…" : "Save note"}
              </button>
            </div>
          </form>
        )}
      </Dialog>
    </div>
  );
}
