import { useState, type ClipboardEvent, type DragEvent, type FormEvent } from "react";
import { Icon } from "../ui/icons.tsx";
import { appendDroppedText, extractDroppedText } from "../workspace/bucket.ts";
import type { Decision, Message, Project, Role, Task } from "../workspace/state.ts";
import {
  deriveRunSummary,
  isProcessActive,
  type Attempt,
  type Run,
  type RunAction,
} from "../runs/index.ts";
import {
  XtermView,
  type TerminalDimensions,
  type TerminalEngineFactory,
} from "./XtermView.tsx";
import {
  formatFolderShort,
  resolveSessionFolder,
} from "./folders.ts";
import {
  encodeTargetId,
  findCurrentTaskForRole,
  isMultiLinePaste,
  isSessionMissingOrStopped,
  parseTargetId,
  type PaneSlot,
  type Session,
} from "./model.ts";

export function TerminalPane({
  paneIndex,
  slot,
  projects,
  roles,
  tasks,
  runs = [],
  attempts = [],
  decisions = [],
  messages = [],
  session,
  output,
  draft,
  focused,
  zoomed,
  busy,
  engineFactory,
  onFocus,
  onSwapTarget,
  onDraftChange,
  onSendInput,
  onTerminalData,
  onRunAction,
  onResolveDecision,
  onResize,
  onDetach,
  onReconnect,
  onStartSession,
  onStopSession,
  onMoveFolder,
  queuedPrompt,
  onSendQueuedPrompt,
  onDismissQueuedPrompt,
  onRequestWriter,
  onToggleMaximize,
  onOpenTarget,
}: {
  paneIndex: number;
  slot: PaneSlot;
  projects: Project[];
  roles: Role[];
  tasks: Task[];
  runs?: Run[];
  attempts?: Attempt[];
  decisions?: Decision[];
  messages?: Message[];
  session: Session | null;
  output: string;
  draft: string;
  focused: boolean;
  zoomed: boolean;
  busy: boolean;
  engineFactory?: TerminalEngineFactory;
  onFocus: () => void;
  onSwapTarget: (projectId: string, roleId: string) => void;
  onDraftChange: (value: string) => void;
  onSendInput: (text: string) => Promise<void> | void;
  onTerminalData?: (data: string) => Promise<void> | void;
  onRunAction?: (
    run: Run,
    action: RunAction,
    context?: string,
  ) => Promise<void> | void;
  onResolveDecision?: (
    decision: Decision,
    response: "grant" | "deny",
  ) => Promise<void> | void;
  onResize?: (dims: TerminalDimensions) => void;
  onDetach?: () => void;
  onReconnect?: (session: Session) => Promise<void> | void;
  onStartSession?: (projectId: string, roleId: string) => Promise<void> | void;
  onStopSession?: (session: Session) => Promise<void> | void;
  onMoveFolder?: () => void;
  queuedPrompt?: string | null;
  onSendQueuedPrompt?: () => Promise<void> | void;
  onDismissQueuedPrompt?: () => void;
  onRequestWriter?: (session: Session) => Promise<void> | void;
  onToggleMaximize: () => void;
  onOpenTarget?: (target: {
    projectId: string;
    taskId?: string;
    roleId?: string;
  }) => void;
}) {
  const [pendingPaste, setPendingPaste] = useState<string | null>(null);
  const [promptDragOver, setPromptDragOver] = useState(false);

  const project = projects.find((p) => p.id === slot.projectId);
  const role = roles.find(
    (r) => r.id === slot.roleId && r.projectId === slot.projectId,
  );
  const currentTask = findCurrentTaskForRole(
    tasks,
    slot.projectId,
    slot.roleId,
  );
  const runSummary = currentTask
    ? deriveRunSummary(currentTask, runs, attempts, decisions, roles)
    : null;
  const taskMessages = currentTask
    ? messages.filter((m) => m.taskId === currentTask.id).slice(-4)
    : [];

  const isSessionPane = slot.kind === "session";
  const missingSession = isSessionPane && isSessionMissingOrStopped(session);
  const isViewer =
    isSessionPane && session !== null && session.attachMode === "viewer";
  const currentFolder = resolveSessionFolder(session, project);

  const dotClass = missingSession
    ? "missing"
    : session?.state === "waiting"
      ? "question"
      : session?.state === "running" || currentTask?.status === "running"
        ? "working"
        : currentTask?.status === "blocked"
          ? "pause"
          : "";

  const kindBadge =
    slot.kind === "activity"
      ? { label: "Managed activity", cls: "activity" }
      : slot.kind === "local"
        ? { label: "Local model", cls: "local" }
        : isViewer
          ? { label: "Read-only viewer", cls: "viewer" }
          : { label: "Interactive CLI", cls: "" };

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!focused) onFocus();
    const trimmed = draft.trim();
    if (!trimmed || isViewer) return;
    await onSendInput(trimmed);
  }

  function handlePaste(e: ClipboardEvent<HTMLInputElement>) {
    if (!focused || isViewer) return;
    const text = e.clipboardData.getData("text");
    if (isMultiLinePaste(text)) {
      e.preventDefault();
      setPendingPaste(text);
    }
  }

  function handlePromptDragOver(e: DragEvent) {
    if (isViewer || missingSession) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setPromptDragOver(true);
  }

  function handlePromptDrop(e: DragEvent) {
    if (isViewer || missingSession) return;
    e.preventDefault();
    setPromptDragOver(false);
    const dropped = extractDroppedText(e.dataTransfer);
    if (!dropped.trim()) return;
    if (!focused) onFocus();
    onDraftChange(appendDroppedText(draft, dropped, { singleLine: true }));
  }

  return (
    <article
      className={focused ? "relay-pane focused" : "relay-pane"}
      data-testid={`terminal-pane-${paneIndex}`}
      onClick={onFocus}
    >
      <div className="relay-pane-strip">
        <span className={`relay-dot ${dotClass}`} title={kindBadge.label} />
        <select
          aria-label={`Pane ${paneIndex + 1} agent`}
          value={encodeTargetId(slot.projectId, slot.roleId)}
          onChange={(e) => {
            const [nextProj, nextRole] = parseTargetId(
              e.target.value,
              slot.projectId,
              slot.roleId,
            );
            onSwapTarget(nextProj, nextRole);
          }}
        >
          {projects.map((p) => {
            const groupRoles = roles.filter((r) => r.projectId === p.id);
            return (
              <optgroup key={p.id} label={p.name}>
                {groupRoles.map((r) => (
                  <option
                    key={r.id}
                    value={encodeTargetId(p.id, r.id)}
                  >
                    {r.name}
                  </option>
                ))}
              </optgroup>
            );
          })}
        </select>

        <small className="relay-ellipsis" title={project?.name ?? ""}>
          {project?.name ?? "No project"}
        </small>

        <span className={`relay-pane-badge ${kindBadge.cls}`}>
          {kindBadge.label}
        </span>

        {onOpenTarget && (
          <button
            type="button"
            className="relay-icon"
            title={currentTask ? "Open task" : "Open project"}
            aria-label={`Open target for pane ${paneIndex + 1}`}
            onClick={(e) => {
              e.stopPropagation();
              onOpenTarget({
                projectId: slot.projectId,
                taskId: currentTask?.id,
                roleId: slot.roleId,
              });
            }}
          >
            <Icon name="jump" />
          </button>
        )}

        {isSessionPane && session && !missingSession && onStopSession && (
          <button
            type="button"
            className="relay-icon"
            title="Stop session"
            aria-label={`Stop session for pane ${paneIndex + 1}`}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              void onStopSession(session);
            }}
          >
            <Icon name="close" />
          </button>
        )}

        <button
          type="button"
          className="relay-icon"
          title={zoomed ? "Restore" : "Maximize"}
          aria-label={`${zoomed ? "Restore" : "Maximize"} pane ${paneIndex + 1}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggleMaximize();
          }}
        >
          <Icon name={zoomed ? "min" : "max"} />
        </button>
      </div>

      {isSessionPane && (currentFolder || onMoveFolder) && (
        <div className="relay-pane-folderbar" data-testid={`pane-folder-${paneIndex}`}>
          <span className="relay-folder-icon-wrap">
            <Icon name="folder" />
            {!missingSession && (
              <span
                className="relay-folder-agent-dot"
                title="Agent active in this folder"
              />
            )}
          </span>
          <code
            className="relay-ellipsis"
            title={currentFolder ?? "No working folder set"}
          >
            {currentFolder ? formatFolderShort(currentFolder) : "No working folder"}
          </code>
          {onMoveFolder && (
            <button
              type="button"
              className="relay-pane-folder-btn"
              disabled={busy}
              aria-label={`Move folder for pane ${paneIndex + 1}`}
              title={
                missingSession
                  ? "Choose working folder to start in"
                  : "Move agent to another working folder"
              }
              onClick={(e) => {
                e.stopPropagation();
                onFocus();
                onMoveFolder();
              }}
            >
              <Icon name="folderMove" />
              <span>Move folder</span>
            </button>
          )}
        </div>
      )}

      {isSessionPane && !missingSession && queuedPrompt && (
        <div
          className="relay-handoff-banner"
          data-testid={`pane-handoff-${paneIndex}`}
        >
          <span className="relay-ellipsis" title={queuedPrompt}>
            Handoff prompt ready: {queuedPrompt}
          </span>
          <div className="relay-actions">
            {onSendQueuedPrompt && (
              <button
                type="button"
                className="relay-primary"
                disabled={busy || isViewer}
                onClick={(e) => {
                  e.stopPropagation();
                  onFocus();
                  void onSendQueuedPrompt();
                }}
              >
                Send prompt
              </button>
            )}
            {onDismissQueuedPrompt && (
              <button
                type="button"
                className="relay-icon"
                aria-label="Dismiss handoff prompt"
                onClick={(e) => {
                  e.stopPropagation();
                  onDismissQueuedPrompt();
                }}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
        </div>
      )}

      {missingSession ? (
        <div className="relay-console">
          <div className="relay-missing-session">
            <strong>
              {session
                ? `Session ${session.state} (${role?.name ?? "Agent"})`
                : `No active session for ${role?.name ?? "this role"}`}
            </strong>
            <p>
              {session
                ? "The previous session is not attached. Reconnect to the existing identity or start a new session."
                : "Switching views never starts a process automatically. Start or reconnect explicitly when ready."}
            </p>
            <div className="relay-actions">
              {session && onReconnect && (
                <button
                  type="button"
                  className="relay-outline"
                  disabled={busy}
                  onClick={() => void onReconnect(session)}
                >
                  Reconnect
                </button>
              )}
              {onStartSession && slot.roleId && (
                <button
                  type="button"
                  className="relay-primary"
                  disabled={busy}
                  onClick={() =>
                    void onStartSession(slot.projectId, slot.roleId)
                  }
                >
                  {session ? "Restart session" : "Start session"}
                </button>
              )}
              {onMoveFolder && slot.roleId && (
                <button
                  type="button"
                  className="relay-outline"
                  disabled={busy}
                  onClick={() => {
                    onFocus();
                    onMoveFolder();
                  }}
                >
                  <Icon name="folderMove" />
                  Start in another folder…
                </button>
              )}
            </div>
          </div>
        </div>
      ) : slot.kind === "session" ? (
        <>
          {isViewer && session && (
            <div
              className="relay-pane-strip"
              style={{ borderTop: 0, justifyContent: "space-between" }}
            >
              <small>Read-only viewer — input disabled</small>
              {onRequestWriter && (
                <button
                  type="button"
                  className="relay-outline"
                  disabled={busy}
                  onClick={() => void onRequestWriter(session)}
                >
                  Attach as writer
                </button>
              )}
            </div>
          )}
          <XtermView
            output={output}
            readOnly={isViewer}
            focused={focused}
            engineFactory={engineFactory}
            onData={(data) =>
              void (onTerminalData ? onTerminalData(data) : onSendInput(data))
            }
            onResize={onResize}
            onDetach={onDetach}
            onFocus={onFocus}
          />
        </>
      ) : (
        <div className="relay-console" data-testid={`pane-feed-${paneIndex}`}>
          <div className="gray">
            {project?.name} / {role?.name ?? "Role"} ·{" "}
            {runSummary?.provider ?? role?.provider ?? "manual"} (
            {kindBadge.label})
          </div>
          <div className="chunk cmd">
            {currentTask
              ? `${runSummary?.stateLabel ?? currentTask.status} · ${currentTask.title}`
              : "Idle · No assigned task"}
          </div>
          {currentTask && currentTask.scope.length > 0 && (
            <div className="gray">
              Scope: {currentTask.scope.join(", ")}
            </div>
          )}
          {runSummary?.pendingDecision && (
            <div className="relay-missing-session" style={{ margin: "10px 0" }}>
              <strong className="ask">
                Approval needed: {runSummary.pendingDecision.actionDigest}
              </strong>
              <div className="relay-actions">
                {onResolveDecision && (
                  <>
                    <button
                      type="button"
                      className="relay-primary"
                      disabled={
                        busy || runSummary.pendingDecision.response !== null
                      }
                      onClick={() =>
                        void onResolveDecision(
                          runSummary.pendingDecision!,
                          "grant",
                        )
                      }
                    >
                      Grant
                    </button>
                    <button
                      type="button"
                      className="relay-outline"
                      disabled={
                        busy || runSummary.pendingDecision.response !== null
                      }
                      onClick={() =>
                        void onResolveDecision(
                          runSummary.pendingDecision!,
                          "deny",
                        )
                      }
                    >
                      Deny
                    </button>
                  </>
                )}
                {onOpenTarget && currentTask && (
                  <button
                    type="button"
                    className="relay-outline"
                    onClick={() =>
                      onOpenTarget({
                        projectId: slot.projectId,
                        taskId: currentTask.id,
                        roleId: slot.roleId,
                      })
                    }
                  >
                    Open task
                  </button>
                )}
              </div>
            </div>
          )}
          {taskMessages.map((m) => (
            <div key={m.id} className="chunk">
              <span className="gray">{m.author}: </span>
              {m.body}
            </div>
          ))}
          {output ? (
            <div className="chunk">{output}</div>
          ) : taskMessages.length === 0 ? (
            <div className="gray">
              {slot.kind === "activity"
                ? "Managed run activity appears here without a shell prompt."
                : "Local model replies appear here. No implied shell privileges."}
            </div>
          ) : null}
          {slot.kind === "activity" &&
            runSummary?.run &&
            isProcessActive(runSummary.run.state) && (
              <div className="relay-actions" style={{ marginTop: 10 }}>
                {onRunAction && (
                  <>
                    <button
                      type="button"
                      className="relay-outline"
                      disabled={
                        busy || !runSummary.attempt?.roleVersion.capabilities.interrupt
                      }
                      title={
                        runSummary.attempt?.roleVersion.capabilities.interrupt
                          ? "Interrupt active turn"
                          : "Provider does not support interrupting a turn"
                      }
                      onClick={() =>
                        void onRunAction(runSummary.run!, "interrupt")
                      }
                    >
                      Interrupt
                    </button>
                    <button
                      type="button"
                      className="relay-outline"
                      disabled={busy}
                      onClick={() =>
                        void onRunAction(runSummary.run!, "cancel")
                      }
                    >
                      Cancel run
                    </button>
                  </>
                )}
              </div>
            )}
        </div>
      )}

      {pendingPaste !== null && (
        <div className="relay-missing-session" style={{ margin: "6px 10px" }}>
          <strong>Confirm multi-line paste</strong>
          <p>
            Send {pendingPaste.split(/\r?\n/).length} lines to{" "}
            {role?.name ?? "this pane"}?
          </p>
          <div className="relay-actions">
            <button
              type="button"
              className="relay-outline"
              onClick={() => setPendingPaste(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="relay-primary"
              onClick={() => {
                const toSend = pendingPaste;
                setPendingPaste(null);
                void onSendInput(toSend);
              }}
            >
              Send paste
            </button>
          </div>
        </div>
      )}

      {slot.kind !== "activity" && (
        <form
          className={
            promptDragOver ? "relay-prompt drag-over" : "relay-prompt"
          }
          onSubmit={handleSubmit}
          onDragOver={handlePromptDragOver}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setPromptDragOver(false);
            }
          }}
          onDrop={handlePromptDrop}
        >
          <span>❯</span>
          <input
            aria-label={`Pane ${paneIndex + 1} input`}
            value={draft}
            disabled={isViewer || missingSession}
            placeholder={
              isViewer
                ? "Read-only viewer"
                : missingSession
                  ? "Reconnect or start session first"
                  : slot.kind === "local"
                    ? "Ask local model or /status"
                    : "Send input or /status"
            }
            onFocus={onFocus}
            onPaste={handlePaste}
            onChange={(e) => onDraftChange(e.target.value)}
          />
          <button
            type="submit"
            aria-label={`Submit pane ${paneIndex + 1}`}
            disabled={isViewer || missingSession || !draft.trim()}
          >
            <Icon name="send" />
          </button>
        </form>
      )}
    </article>
  );
}
