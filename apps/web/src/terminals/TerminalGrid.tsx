import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Snapshot, Transport } from "@relay/contracts";
import "./terminals.css";
import { Icon } from "../ui/icons.tsx";
import { createRequestId, type Decision } from "../workspace/state.ts";
import type { Run, RunAction } from "../runs/index.ts";
import { TerminalPane } from "./TerminalPane.tsx";
import { MoveFolderDialog } from "./MoveFolderDialog.tsx";
import { OpenFoldersBar } from "./OpenFoldersBar.tsx";
import {
  buildOpenWorkingFolders,
  filterVisibleWorkingFolders,
  resolveSessionFolder,
  type ActiveFolderAgent,
} from "./folders.ts";
import type { TerminalEngineFactory } from "./XtermView.tsx";
import {
  buildLayoutSavePayload,
  defaultProjectLayout,
  effectivePaneCount,
  encodeTargetId,
  findSessionForPane,
  isMobileViewport,
  isSessionMissingOrStopped,
  resolveProfileIdForRole,
  swapPaneTarget,
  type PaneCount,
  type ProjectTerminalLayout,
  type Session,
} from "./model.ts";

export interface TerminalGridProps {
  client: Transport;
  demoMode?: boolean;
  projectId?: string | null;
  pausedProjectIds?: string[];
  sidebarHidden?: boolean;
  onToggleSidebar?: () => void;
  onOpenTarget?: (target: {
    projectId: string;
    taskId?: string;
    roleId?: string;
  }) => void;
  onCloseTerminals?: () => void;
  toolbarSlot?: ReactNode;
  engineFactory?: TerminalEngineFactory;
}

const LAYOUT_OPTIONS: Array<{ count: PaneCount; icon: "single" | "split" | "grid" }> =
  [
    { count: 1, icon: "single" },
    { count: 2, icon: "split" },
    { count: 4, icon: "grid" },
  ];

export function TerminalGrid({
  client,
  demoMode = false,
  projectId,
  pausedProjectIds,
  sidebarHidden: controlledSidebarHidden,
  onToggleSidebar,
  onOpenTarget,
  onCloseTerminals,
  toolbarSlot,
  engineFactory,
}: TerminalGridProps) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [layoutsByProject, setLayoutsByProject] = useState<
    Record<string, ProjectTerminalLayout>
  >({});
  const [focusedPane, setFocusedPane] = useState(0);
  const focusedPaneRef = useRef(0);
  const [zoomedPane, setZoomedPane] = useState<number | null>(null);
  const [localWide, setLocalWide] = useState(false);
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? isMobileViewport(window.innerWidth) : false,
  );

  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [queuedPrompts, setQueuedPrompts] = useState<Record<string, string>>({});
  const [moveDialog, setMoveDialog] = useState<{
    paneIndex: number;
    projectId: string;
    roleId: string;
    session: Session | null;
    initialTargetFolder?: string;
  } | null>(null);
  const socketsRef = useRef<Map<string, WebSocket>>(new Map());
  const leaseTimersRef = useRef<Map<string, ReturnType<typeof setInterval>>>(
    new Map(),
  );
  const dimsRef = useRef<Map<string, { cols: number; rows: number }>>(
    new Map(),
  );
  const attachingRef = useRef<Set<string>>(new Set());
  const failedAttachRef = useRef<Set<string>>(new Set());

  const handleFocusPane = useCallback((paneIdx: number) => {
    focusedPaneRef.current = paneIdx;
    setFocusedPane(paneIdx);
  }, []);

  const refresh = useCallback(async () => {
    const next = await client.request("GET /snapshot", {});
    setSnap(next);
    return next;
  }, [client]);

  const clearLeaseTimer = useCallback((sessionId: string) => {
    const timer = leaseTimersRef.current.get(sessionId);
    if (timer !== undefined) {
      clearInterval(timer);
      leaseTimersRef.current.delete(sessionId);
    }
  }, []);

  const detachSessionSocket = useCallback(
    (sessionId: string) => {
      clearLeaseTimer(sessionId);
      const ws = socketsRef.current.get(sessionId);
      if (!ws) return;
      socketsRef.current.delete(sessionId);
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "detach" }));
        }
        ws.close();
      } catch {
        // Ignore already-closed socket
      }
    },
    [clearLeaseTimer],
  );

  useEffect(() => {
    return () => {
      for (const sessionId of [...socketsRef.current.keys()]) {
        detachSessionSocket(sessionId);
      }
    };
  }, [detachSessionSocket]);

  const openSessionSocket = useCallback(
    (
      sessionId: string,
      ticket: string,
      targetKey: string,
      lease?: { holder: string; expiresAt: string } | null,
    ) => {
      if (
        demoMode ||
        typeof window === "undefined" ||
        typeof WebSocket === "undefined" ||
        !window.location.protocol.startsWith("http")
      ) {
        return;
      }
      failedAttachRef.current.delete(sessionId);
      detachSessionSocket(sessionId);
      const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(
        `${wsProtocol}//${window.location.host}/api/v1/terminal/${encodeURIComponent(sessionId)}`,
      );
      ws.binaryType = "arraybuffer";
      const decoder = new TextDecoder();
      socketsRef.current.set(sessionId, ws);

      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ ticket }));
        const dims = dimsRef.current.get(sessionId);
        if (dims) {
          ws.send(
            JSON.stringify({
              type: "resize",
              cols: dims.cols,
              rows: dims.rows,
            }),
          );
        }
        if (lease) {
          clearLeaseTimer(sessionId);
          const timer = setInterval(() => {
            if (
              socketsRef.current.get(sessionId) !== ws ||
              ws.readyState !== WebSocket.OPEN
            ) {
              clearLeaseTimer(sessionId);
              return;
            }
            ws.send(
              JSON.stringify({
                type: "lease",
                lease: {
                  holder: lease.holder,
                  expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
                },
              }),
            );
          }, 60_000);
          leaseTimersRef.current.set(sessionId, timer);
        }
      });
      ws.addEventListener("message", (event) => {
        if (event.data instanceof ArrayBuffer) {
          const text = decoder.decode(new Uint8Array(event.data), {
            stream: true,
          });
          if (text) {
            setOutputs((prev) => ({
              ...prev,
              [targetKey]: `${prev[targetKey] ?? ""}${text}`,
            }));
          }
          return;
        }
        if (typeof event.data === "string") {
          try {
            const msg = JSON.parse(event.data) as {
              type?: string;
              code?: string;
              message?: string;
            };
            if (msg.type === "error") {
              failedAttachRef.current.add(sessionId);
              setError(msg.message || "Terminal connection error.");
            } else if (msg.type === "state") {
              void refresh().catch(() => {});
            }
          } catch {
            // Ignore malformed control frame
          }
        }
      });
      ws.addEventListener("close", (event) => {
        if (socketsRef.current.get(sessionId) === ws) {
          clearLeaseTimer(sessionId);
          socketsRef.current.delete(sessionId);
          if (event.code >= 4000) {
            failedAttachRef.current.add(sessionId);
          }
        }
      });
    },
    [demoMode, detachSessionSocket, clearLeaseTimer, refresh],
  );

  const wide =
    controlledSidebarHidden !== undefined ? controlledSidebarHidden : localWide;

  useEffect(() => {
    if (controlledSidebarHidden !== undefined) return;
    document.body.classList.toggle("wide", localWide);
    return () => {
      document.body.classList.remove("wide");
    };
  }, [controlledSidebarHidden, localWide]);

  useEffect(() => {
    const onResize = () => setIsMobile(isMobileViewport(window.innerWidth));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && zoomedPane !== null) {
        e.preventDefault();
        setZoomedPane(null);
      }
      if (e.ctrlKey && e.code === "Backquote" && onCloseTerminals) {
        e.preventDefault();
        onCloseTerminals();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [zoomedPane, onCloseTerminals]);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | null = null;

    (async () => {
      try {
        const initial = await refresh();
        if (!active) return;
        setLoading(false);

        unsubscribe = client.subscribe(initial.cursor, () => {
          if (!active) return;
          void refresh().catch(() => {});
        });
      } catch (err) {
        if (!active) return;
        setError(
          err instanceof Error ? err.message : "Unable to load terminal grid.",
        );
        setLoading(false);
      }
    })();

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [client, refresh]);

  const projects = snap?.projects ?? [];
  const roles = snap?.roles ?? [];
  const tasks = snap?.tasks ?? [];
  const runs = snap?.runs ?? [];
  const attempts = snap?.attempts ?? [];
  const decisions = snap?.decisions ?? [];
  const messages = snap?.messages ?? [];
  const sessions = snap?.sessions ?? [];

  async function handleRunAction(
    run: Run,
    action: RunAction,
    context?: string,
  ) {
    setBusy(true);
    setError(null);
    try {
      await client.request("POST /runs/{id}/actions", {
        requestId: createRequestId(`term-${action}`),
        id: run.id,
        revision: run.revision,
        action,
        context,
      });
      await refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : `Run ${action} failed.`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveDecision(
    decision: Decision,
    response: "grant" | "deny",
  ) {
    if (decision.response !== null) return;
    setBusy(true);
    setError(null);
    try {
      await client.request("POST /decisions/{id}/resolve", {
        requestId: createRequestId("term-dec"),
        id: decision.id,
        revision: decision.revision,
        attemptId: decision.attemptId,
        actionDigest: decision.actionDigest,
        response,
      });
      await refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not resolve decision.",
      );
    } finally {
      setBusy(false);
    }
  }

  const activeProjectId =
    (projectId && projects.some((p) => p.id === projectId)
      ? projectId
      : projects[0]?.id) ?? "";

  const currentLayout = useMemo(() => {
    if (!activeProjectId) {
      return { count: 1 as PaneCount, panes: [] };
    }
    const existing = layoutsByProject[activeProjectId];
    if (existing) return existing;
    const saved = snap?.layouts.find((l) => l.projectId === activeProjectId);
    return defaultProjectLayout(activeProjectId, roles, saved);
  }, [activeProjectId, layoutsByProject, snap?.layouts, roles]);

  async function persistLayout(nextLayout: ProjectTerminalLayout) {
    if (!activeProjectId) return;
    setLayoutsByProject((prev) => ({
      ...prev,
      [activeProjectId]: nextLayout,
    }));
    const saved = snap?.layouts.find((l) => l.projectId === activeProjectId);
    try {
      await client.request(
        "PUT /projects/{id}/layout",
        buildLayoutSavePayload(
          activeProjectId,
          saved?.revision ?? 0,
          nextLayout,
          createRequestId("layout"),
        ),
      );
    } catch {
      // Layout stays preserved in local per-project state if server route is unregistered
    }
  }

  function handleSetCount(count: PaneCount) {
    setZoomedPane(null);
    void persistLayout({ ...currentLayout, count });
  }

  function handleSwapPane(paneIndex: number, nextProj: string, nextRole: string) {
    const nextPanes = swapPaneTarget(
      currentLayout.panes,
      paneIndex,
      nextProj,
      nextRole,
      roles,
    );
    void persistLayout({ ...currentLayout, panes: nextPanes });
  }

  async function handleReconnect(session: Session) {
    setBusy(true);
    setError(null);
    failedAttachRef.current.delete(session.id);
    attachingRef.current.add(session.id);
    try {
      const attached = await client.request("POST /sessions/{id}/attach", {
        requestId: createRequestId("attach"),
        id: session.id,
        revision: session.revision,
        mode: "writer",
      });
      const targetKey = encodeTargetId(session.projectId, session.roleId);
      openSessionSocket(session.id, attached.ticket, targetKey, attached.lease);
      await refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not reconnect session.",
      );
    } finally {
      attachingRef.current.delete(session.id);
      setBusy(false);
    }
  }

  async function handleStartSession(
    projId: string,
    roleId: string,
    cwd?: string,
  ) {
    setBusy(true);
    setError(null);
    try {
      const role = roles.find((r) => r.id === roleId && r.projectId === projId);
      const profileId = resolveProfileIdForRole(role);
      const created = await client.request("POST /sessions", {
        requestId: createRequestId("sess"),
        projectId: projId,
        roleId,
        profileId,
        ...(cwd ? { cwd } : {}),
      });
      if (!demoMode) {
        attachingRef.current.add(created.id);
        try {
          const attached = await client.request("POST /sessions/{id}/attach", {
            requestId: createRequestId("attach"),
            id: created.id,
            revision: created.revision,
            mode: "writer",
          });
          openSessionSocket(
            created.id,
            attached.ticket,
            encodeTargetId(projId, roleId),
            attached.lease,
          );
        } catch (attachErr) {
          setError(
            attachErr instanceof Error
              ? attachErr.message
              : "Session started, but live attachment failed.",
          );
        } finally {
          attachingRef.current.delete(created.id);
        }
      }
      await refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not start session.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleMoveFolder(
    projId: string,
    roleId: string,
    session: Session | null,
    targetFolder: string,
    handoffPrompt = "",
  ) {
    setBusy(true);
    setError(null);
    const targetKey = encodeTargetId(projId, roleId);
    try {
      const role = roles.find((r) => r.id === roleId && r.projectId === projId);
      const profileId = resolveProfileIdForRole(role);
      let nextSession: Session;

      if (session && !isSessionMissingOrStopped(session)) {
        detachSessionSocket(session.id);
        nextSession = await client.request("POST /sessions/{id}/move", {
          requestId: createRequestId("move"),
          id: session.id,
          revision: session.revision,
          cwd: targetFolder,
          profileId,
        });
      } else {
        nextSession = await client.request("POST /sessions", {
          requestId: createRequestId("sess-dir"),
          projectId: projId,
          roleId,
          profileId,
          cwd: targetFolder,
        });
      }

      setOutputs((prev) => ({
        ...prev,
        [targetKey]: demoMode
          ? `[Working folder: ${nextSession.cwd ?? targetFolder}]\n`
          : "",
      }));

      if (handoffPrompt) {
        setQueuedPrompts((prev) => ({ ...prev, [targetKey]: handoffPrompt }));
      }

      if (!demoMode) {
        attachingRef.current.add(nextSession.id);
        try {
          const attached = await client.request("POST /sessions/{id}/attach", {
            requestId: createRequestId("attach"),
            id: nextSession.id,
            revision: nextSession.revision,
            mode: "writer",
          });
          openSessionSocket(
            nextSession.id,
            attached.ticket,
            targetKey,
            attached.lease,
          );
        } catch (attachErr) {
          setError(
            attachErr instanceof Error
              ? attachErr.message
              : "Moved folder, but live attachment failed.",
          );
        } finally {
          attachingRef.current.delete(nextSession.id);
        }
      }

      setMoveDialog(null);
      await refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not move working folder.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleStopSession(session: Session) {
    setBusy(true);
    setError(null);
    try {
      detachSessionSocket(session.id);
      await client.request("POST /sessions/{id}/stop", {
        requestId: createRequestId("stop"),
        id: session.id,
        revision: session.revision,
        runtimeIdentity: session.runtimeIdentity,
      });
      await refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not stop session.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestWriter(session: Session) {
    setBusy(true);
    setError(null);
    failedAttachRef.current.delete(session.id);
    attachingRef.current.add(session.id);
    try {
      const attached = await client.request("POST /sessions/{id}/attach", {
        requestId: createRequestId("writer"),
        id: session.id,
        revision: session.revision,
        mode: "writer",
      });
      openSessionSocket(
        session.id,
        attached.ticket,
        encodeTargetId(session.projectId, session.roleId),
        attached.lease,
      );
      await refresh();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not acquire writer lease.",
      );
    } finally {
      attachingRef.current.delete(session.id);
      setBusy(false);
    }
  }

  async function handleSendInput(
    paneIndex: number,
    targetKey: string,
    text: string,
    session: Session | null,
  ) {
    if (paneIndex !== focusedPaneRef.current) return;
    const ws = session ? socketsRef.current.get(session.id) : undefined;
    if (ws && ws.readyState === WebSocket.OPEN) {
      setDrafts((prev) => ({ ...prev, [targetKey]: "" }));
      const encoder = new TextEncoder();
      const body = text.replace(/[\r\n]+$/, "");
      if (body) {
        ws.send(encoder.encode(body));
        window.setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(encoder.encode("\r"));
          }
        }, 40);
      } else {
        ws.send(encoder.encode("\r"));
      }
      return;
    }
    if (!demoMode && session && session.state === "running") {
      try {
        await client.request("POST /sessions/{id}/send", {
          requestId: createRequestId("send"),
          id: session.id,
          text,
        });
        setDrafts((prev) => ({ ...prev, [targetKey]: "" }));
        return;
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Terminal session is not attached. Reconnect before sending input.",
        );
        return;
      }
    }
    setDrafts((prev) => ({ ...prev, [targetKey]: "" }));
    setOutputs((prev) => {
      const existing = prev[targetKey] ?? "";
      const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
      return {
        ...prev,
        [targetKey]: `${existing}${prefix}❯ ${text}\n`,
      };
    });
  }

  function handleTerminalData(
    paneIndex: number,
    targetKey: string,
    data: string,
    session: Session | null,
  ) {
    if (paneIndex !== focusedPaneRef.current) return;
    const ws = session ? socketsRef.current.get(session.id) : undefined;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(new TextEncoder().encode(data));
      return;
    }
    if (!demoMode && session && session.state === "running") {
      if (!error) {
        setError(
          "Terminal is not connected to the live session. Reconnect to send input.",
        );
      }
      return;
    }
    const normalized = data
      .replace(/\r\n?/g, "\n")
      .replace(/[\x7f\b]/g, "\b \b");
    if (!normalized) return;
    setOutputs((prev) => ({
      ...prev,
      [targetKey]: `${prev[targetKey] ?? ""}${normalized}`,
    }));
  }

  function handleResize(session: Session | null, dims: { cols: number; rows: number }) {
    if (!session) return;
    dimsRef.current.set(session.id, dims);
    const ws = socketsRef.current.get(session.id);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "resize", cols: dims.cols, rows: dims.rows }));
    }
  }

  const openFolders = useMemo(
    () => (snap ? buildOpenWorkingFolders(snap) : []),
    [snap],
  );
  const visibleOpenFolders = useMemo(
    () => filterVisibleWorkingFolders(openFolders, pausedProjectIds),
    [openFolders, pausedProjectIds],
  );

  const visibleCount = effectivePaneCount(
    currentLayout.count,
    isMobile,
    zoomedPane,
  );
  const visibleIndices = useMemo(
    () =>
      zoomedPane !== null
        ? [zoomedPane]
        : Array.from({ length: visibleCount }, (_, i) => i),
    [zoomedPane, visibleCount],
  );

  const focusedSlot = currentLayout.panes[focusedPane] ?? null;
  const focusedProject = focusedSlot
    ? projects.find((p) => p.id === focusedSlot.projectId)
    : undefined;
  const focusedRole = focusedSlot
    ? roles.find(
        (r) =>
          r.id === focusedSlot.roleId && r.projectId === focusedSlot.projectId,
      )
    : undefined;
  const focusedSession = focusedSlot
    ? findSessionForPane(sessions, focusedSlot.projectId, focusedSlot.roleId)
    : null;
  const focusedFolder = resolveSessionFolder(focusedSession, focusedProject);
  const canMoveFocused = Boolean(
    focusedSlot && focusedSlot.kind === "session" && focusedSlot.roleId,
  );

  function handleFocusAgent(agent: ActiveFolderAgent) {
    const existingVisible = visibleIndices.find((idx) => {
      const slot = currentLayout.panes[idx];
      return (
        slot &&
        slot.projectId === agent.projectId &&
        slot.roleId === agent.roleId
      );
    });
    if (existingVisible !== undefined) {
      handleFocusPane(existingVisible);
      return;
    }
    handleSwapPane(focusedPaneRef.current, agent.projectId, agent.roleId);
  }

  useEffect(() => {
    if (
      demoMode ||
      typeof window === "undefined" ||
      typeof WebSocket === "undefined" ||
      !window.location.protocol.startsWith("http")
    ) {
      return;
    }
    for (const paneIdx of visibleIndices) {
      const slot = currentLayout.panes[paneIdx];
      if (!slot || slot.kind !== "session") continue;
      const session = findSessionForPane(sessions, slot.projectId, slot.roleId);
      if (
        !session ||
        session.state !== "running" ||
        socketsRef.current.has(session.id) ||
        attachingRef.current.has(session.id) ||
        failedAttachRef.current.has(session.id)
      ) {
        continue;
      }
      attachingRef.current.add(session.id);
      const targetKey = encodeTargetId(slot.projectId, slot.roleId);
      client
        .request("POST /sessions/{id}/attach", {
          requestId: createRequestId("reattach"),
          id: session.id,
          revision: session.revision,
          mode: session.attachMode,
        })
        .then((attached) => {
          openSessionSocket(
            session.id,
            attached.ticket,
            targetKey,
            attached.lease,
          );
        })
        .catch((attachErr) => {
          failedAttachRef.current.add(session.id);
          setError(
            attachErr instanceof Error
              ? attachErr.message
              : "Could not attach to live terminal session.",
          );
        })
        .finally(() => {
          attachingRef.current.delete(session.id);
        });
    }
  }, [demoMode, visibleIndices, currentLayout.panes, sessions, client, openSessionSocket]);

  if (loading) {
    return <p className="relay-empty">Loading terminals…</p>;
  }

  if (projects.length === 0) {
    return (
      <p className="relay-empty">
        Add or import a project before opening terminals.
      </p>
    );
  }

  return (
    <div className="relay-termview">
      {error && (
        <div className="relay-notice error" role="alert">
          <Icon name="question" />
          <div className="relay-grow">{error}</div>
          <button
            type="button"
            className="relay-icon"
            aria-label="Dismiss terminal error"
            onClick={() => setError(null)}
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      <div className="relay-term-toolbar">
        <div className="relay-term-tools" data-slot="terminal-tools">
          {toolbarSlot}
        </div>
        <div className="relay-layout-controls" role="toolbar" aria-label="Grid layout">
          {LAYOUT_OPTIONS.map(({ count, icon }) => (
            <button
              key={count}
              type="button"
              title={`${count} pane layout`}
              aria-label={`${count} pane layout`}
              className={
                zoomedPane === null && visibleCount === count ? "current" : ""
              }
              onClick={() => handleSetCount(count)}
            >
              <Icon name={icon} />
              {count}
            </button>
          ))}

          <button
            type="button"
            className="relay-desktop"
            title={wide ? "Show sidebar" : "Hide sidebar"}
            aria-label={wide ? "Show sidebar" : "Hide sidebar"}
            onClick={() => {
              if (onToggleSidebar) onToggleSidebar();
              else setLocalWide((v) => !v);
            }}
          >
            <Icon name="side" />
          </button>
        </div>
      </div>

      <OpenFoldersBar
        folders={visibleOpenFolders}
        focusedFolder={focusedFolder}
        focusedRoleName={focusedRole?.name ?? null}
        canMoveFocused={canMoveFocused}
        busy={busy}
        onFocusAgent={handleFocusAgent}
        onQuickMoveFocusedToFolder={(folderPath) => {
          if (!focusedSlot) return;
          void handleMoveFolder(
            focusedSlot.projectId,
            focusedSlot.roleId,
            focusedSession,
            folderPath,
          );
        }}
        onOpenMoveDialog={(initialFolder) => {
          if (!focusedSlot) return;
          setMoveDialog({
            paneIndex: focusedPane,
            projectId: focusedSlot.projectId,
            roleId: focusedSlot.roleId,
            session: focusedSession,
            initialTargetFolder: initialFolder,
          });
        }}
      />

      <div
        className={`relay-deck ${visibleIndices.length === 1 ? "solo" : visibleIndices.length === 4 ? "four" : ""}`}
      >
        {visibleIndices.map((paneIdx) => {
          const slot = currentLayout.panes[paneIdx] ?? {
            projectId: activeProjectId,
            roleId: roles.find((r) => r.projectId === activeProjectId)?.id ?? "",
            kind: "session" as const,
          };
          const targetKey = encodeTargetId(slot.projectId, slot.roleId);
          const session = findSessionForPane(
            sessions,
            slot.projectId,
            slot.roleId,
          );

          return (
            <TerminalPane
              key={`${paneIdx}:${targetKey}`}
              paneIndex={paneIdx}
              slot={slot}
              projects={projects}
              roles={roles}
              tasks={tasks}
              runs={runs}
              attempts={attempts}
              decisions={decisions}
              messages={messages}
              session={session}
              output={outputs[targetKey] ?? ""}
              draft={drafts[targetKey] ?? ""}
              focused={focusedPane === paneIdx}
              zoomed={zoomedPane === paneIdx}
              busy={busy}
              engineFactory={engineFactory}
              onFocus={() => handleFocusPane(paneIdx)}
              onSwapTarget={(nextProj, nextRole) =>
                handleSwapPane(paneIdx, nextProj, nextRole)
              }
              onDraftChange={(val) =>
                setDrafts((prev) => ({ ...prev, [targetKey]: val }))
              }
              onSendInput={(text) =>
                handleSendInput(paneIdx, targetKey, text, session)
              }
              onTerminalData={(data) =>
                handleTerminalData(paneIdx, targetKey, data, session)
              }
              onRunAction={handleRunAction}
              onResolveDecision={handleResolveDecision}
              onResize={(dims) => handleResize(session, dims)}
              onDetach={() => {
                if (session) detachSessionSocket(session.id);
              }}
              onReconnect={handleReconnect}
              onStartSession={handleStartSession}
              onStopSession={handleStopSession}
              onMoveFolder={
                slot.kind === "session" && slot.roleId
                  ? () =>
                      setMoveDialog({
                        paneIndex: paneIdx,
                        projectId: slot.projectId,
                        roleId: slot.roleId,
                        session,
                      })
                  : undefined
              }
              queuedPrompt={queuedPrompts[targetKey] ?? null}
              onSendQueuedPrompt={
                queuedPrompts[targetKey]
                  ? async () => {
                      const text = queuedPrompts[targetKey];
                      if (!text) return;
                      handleFocusPane(paneIdx);
                      setQueuedPrompts((prev) => {
                        const next = { ...prev };
                        delete next[targetKey];
                        return next;
                      });
                      await handleSendInput(paneIdx, targetKey, text, session);
                    }
                  : undefined
              }
              onDismissQueuedPrompt={() =>
                setQueuedPrompts((prev) => {
                  const next = { ...prev };
                  delete next[targetKey];
                  return next;
                })
              }
              onRequestWriter={handleRequestWriter}
              onToggleMaximize={() =>
                setZoomedPane((prev) => (prev === paneIdx ? null : paneIdx))
              }
              onOpenTarget={onOpenTarget}
            />
          );
        })}
      </div>

      <div className="relay-tfoot">
        <span>
          Detaching a view preserves running sessions. Input reaches only the
          focused writer pane.
        </span>
        <span className="key">Ctrl + ` &nbsp; Toggle terminals · Esc Restore</span>
      </div>

      {moveDialog && (
        <MoveFolderDialog
          open={true}
          roleName={
            roles.find(
              (r) =>
                r.id === moveDialog.roleId &&
                r.projectId === moveDialog.projectId,
            )?.name ?? "Agent"
          }
          provider={
            roles.find(
              (r) =>
                r.id === moveDialog.roleId &&
                r.projectId === moveDialog.projectId,
            )?.provider
          }
          currentFolder={resolveSessionFolder(
            moveDialog.session,
            projects.find((p) => p.id === moveDialog.projectId),
          )}
          hasActiveSession={
            moveDialog.session !== null &&
            !isSessionMissingOrStopped(moveDialog.session)
          }
          openFolders={openFolders}
          busy={busy}
          initialTargetFolder={moveDialog.initialTargetFolder}
          onClose={() => setMoveDialog(null)}
          onConfirm={(targetFolder, handoffPrompt) =>
            handleMoveFolder(
              moveDialog.projectId,
              moveDialog.roleId,
              moveDialog.session,
              targetFolder,
              handoffPrompt,
            )
          }
        />
      )}
    </div>
  );
}
