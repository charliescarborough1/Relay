import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSocket } from "@fastify/websocket";
import * as contracts from "@relay/contracts";
import {
  sockets,
  transitionProcess,
  type Input,
  type Output,
} from "@relay/contracts";
import type { z } from "zod";
import { type Auth, type Session as AuthSession } from "../auth/index.ts";
import { fail } from "../store/errors.ts";
import type { Store } from "../store/index.ts";
import {
  buildInteractiveCliEnv,
  checkInteractiveOllamaModel,
  DEFAULT_LAUNCH_PROFILES,
  inferProfileIdForProvider,
  normalizeOllamaHost,
  resolveProfile,
  type LaunchProfile,
} from "./profiles.ts";
import {
  createTmuxDriver,
  formatRuntimeIdentity,
  parseRuntimeIdentity,
  type PtyClient,
  type RuntimeIdentity,
  type TmuxDriver,
} from "./tmux.ts";

type TerminalSession = z.infer<typeof contracts.session>;
type Project = z.infer<typeof contracts.project>;
type Role = z.infer<typeof contracts.role>;
type Lease = z.infer<typeof contracts.lease>;
type AttachMode = z.infer<typeof contracts.attachMode>;

export const terminalClosing = {
  invalid: 4400,
  signedOut: 4401,
  denied: 4403,
  unavailable: 4404,
} as const;

const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const MAX_PTY_COLS = 500;
const MAX_PTY_ROWS = 500;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_LEASE_TTL_MS = 5 * 60_000;
const DEFAULT_TICKET_TTL_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;

const TERMINAL_STATES = new Set([
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
  "unknown",
]);

interface ActiveLease {
  holder: string;
  expiresAt: number;
  attachmentId: string | null;
}

interface AttachTicket {
  sessionId: string;
  actor: string;
  mode: AttachMode;
  lease: Lease | null;
  expiresAt: number;
}

interface ActiveAttachment {
  id: string;
  mode: AttachMode;
  socket: WebSocket;
  pty: PtyClient;
  detach: () => void;
}

export interface TerminalManagerOptions {
  store: Store;
  auth: Auth;
  socketDir?: string;
  profiles?: ReadonlyMap<string, LaunchProfile>;
  tmux?: TmuxDriver;
  now?: () => number;
  leaseTtlMs?: number;
  ticketTtlMs?: number;
  minTrust?: "metadata" | "read" | "isolated";
  ollamaHost?: string;
  ollamaFetch?: typeof fetch;
  resolveCwd?: (
    project: Project,
    role: Role,
    profileId: string,
    tx?: {
      db: Parameters<Parameters<Store["mutate"]>[3]>[0];
      emit: Parameters<Parameters<Store["mutate"]>[3]>[1];
    },
  ) => { cwd: string; workspaceId?: string };
}

function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function resolveDirectoryPath(rawPath: string): string {
  const expanded = expandHomePath(rawPath);
  if (!expanded) {
    fail("invalid_input", "Working folder path cannot be empty");
  }
  try {
    const realCwd = realpathSync(expanded);
    if (!statSync(realCwd).isDirectory()) {
      fail("invalid_input", `Folder is not a directory: ${rawPath}`);
    }
    return realCwd;
  } catch (error) {
    if (error instanceof Error && error.name === "StoreError") throw error;
    fail("invalid_input", `Folder does not exist or is inaccessible: ${rawPath}`);
  }
}

function defaultSocketDir(): string {
  const candidate = join(tmpdir(), "relay-tmux");
  // macOS Unix-domain sockets are capped at 104 bytes including the socket filename.
  return Buffer.byteLength(candidate, "utf8") < 75
    ? candidate
    : "/tmp/relay-tmux";
}

export class TerminalManager {
  readonly #store: Store;
  readonly #auth: Auth;
  readonly #socketDir: string;
  readonly #profiles: ReadonlyMap<string, LaunchProfile>;
  readonly #tmux: TmuxDriver;
  readonly #now: () => number;
  readonly #leaseTtlMs: number;
  readonly #ticketTtlMs: number;
  readonly #minTrust: "metadata" | "read" | "isolated";
  readonly #ollamaHost?: string;
  readonly #ollamaFetch?: typeof fetch;
  readonly #resolveCwd?: (
    project: Project,
    role: Role,
    profileId: string,
    tx?: {
      db: Parameters<Parameters<Store["mutate"]>[3]>[0];
      emit: Parameters<Parameters<Store["mutate"]>[3]>[1];
    },
  ) => { cwd: string; workspaceId?: string };

  readonly #leases = new Map<string, ActiveLease>();
  readonly #tickets = new Map<string, AttachTicket>();
  readonly #attachments = new Map<string, Set<ActiveAttachment>>();

  constructor(options: TerminalManagerOptions) {
    this.#store = options.store;
    this.#auth = options.auth;
    this.#socketDir = options.socketDir ?? defaultSocketDir();
    this.#profiles = options.profiles ?? DEFAULT_LAUNCH_PROFILES;
    this.#tmux = options.tmux ?? createTmuxDriver();
    this.#now = options.now ?? Date.now;
    this.#leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.#ticketTtlMs = options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS;
    this.#minTrust = options.minTrust ?? "read";
    this.#ollamaHost = options.ollamaHost;
    this.#ollamaFetch = options.ollamaFetch;
    this.#resolveCwd = options.resolveCwd;
  }

  get socketDir(): string {
    return this.#socketDir;
  }

  #findSession(sessionId: string): TerminalSession | undefined {
    return this.#store.snapshot().sessions.find((s) => s.id === sessionId);
  }

  #findSessionInDb(
    db: Parameters<Parameters<Store["mutate"]>[3]>[0],
    sessionId: string,
  ): TerminalSession | undefined {
    const row = db
      .prepare("SELECT body FROM sessions WHERE id = ?")
      .get(sessionId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as TerminalSession) : undefined;
  }

  #getSession(sessionId: string): TerminalSession {
    return (
      this.#findSession(sessionId) ?? fail("not_found", "No such session")
    );
  }

  #getSessionInDb(
    db: Parameters<Parameters<Store["mutate"]>[3]>[0],
    sessionId: string,
  ): TerminalSession {
    return (
      this.#findSessionInDb(db, sessionId) ??
      fail("not_found", "No such session")
    );
  }

  #validateLaunchTarget(
    db: Parameters<Parameters<Store["mutate"]>[3]>[0],
    emit: Parameters<Parameters<Store["mutate"]>[3]>[1],
    projectId: string,
    roleId: string,
    profileId: string,
    overrideCwd?: string,
  ): string {
    const projectRow = db
      .prepare("SELECT body FROM projects WHERE id = ?")
      .get(projectId) as { body: string } | undefined;
    if (!projectRow) fail("not_found", "No such project");
    const project = JSON.parse(projectRow.body) as Project;
    const trustOrder = ["metadata", "read", "isolated"] as const;
    if (
      trustOrder.indexOf(project.trust) < trustOrder.indexOf(this.#minTrust)
    ) {
      fail("denied_scope", `Project trust must be at least ${this.#minTrust}`);
    }

    const roleRow = db
      .prepare("SELECT body FROM roles WHERE id = ?")
      .get(roleId) as { body: string } | undefined;
    if (!roleRow) fail("not_found", "No such role");
    const role = JSON.parse(roleRow.body) as Role;
    if (role.projectId !== project.id) {
      fail("denied_scope", "Role belongs to another project");
    }
    if (overrideCwd !== undefined) {
      return resolveDirectoryPath(overrideCwd);
    }
    const targetFolder = this.#resolveCwd
      ? this.#resolveCwd(project, role, profileId, { db, emit }).cwd
      : project.source.canonicalFolder;
    if (!targetFolder || (!this.#resolveCwd && !project.source.available)) {
      fail(
        "invalid_input",
        "Project has no available local folder for a terminal session",
      );
    }
    let realCwd: string;
    try {
      realCwd = realpathSync(targetFolder);
      if (!statSync(realCwd).isDirectory()) {
        fail("invalid_input", "Project folder is not a directory");
      }
    } catch (error) {
      if (error instanceof Error && error.name === "StoreError") throw error;
      fail("invalid_input", "Project folder does not exist or is inaccessible");
    }
    if (!this.#resolveCwd && realCwd !== targetFolder) {
      fail("denied_scope", "Project folder path changed; relink before launching");
    }
    return realCwd;
  }

  #activeLease(sessionId: string): ActiveLease | undefined {
    const lease = this.#leases.get(sessionId);
    if (!lease) return undefined;
    if (lease.expiresAt <= this.#now()) {
      this.#leases.delete(sessionId);
      return undefined;
    }
    return lease;
  }

  #releaseAttachmentLease(sessionId: string, attachmentId: string): void {
    const lease = this.#leases.get(sessionId);
    if (lease && lease.attachmentId === attachmentId) {
      this.#leases.delete(sessionId);
    }
  }

  #transitionSession(
    session: TerminalSession,
    nextState: TerminalSession["state"],
    summary: string,
    actor = "system:terminal",
  ): TerminalSession {
    transitionProcess(session.state, nextState);
    const requestId = `reconcile:${session.id}:${session.revision}:${nextState}`;
    return this.#store.mutate(actor, "session.reconcile", { requestId }, (db, emit) => {
      const updated = contracts.session.parse({
        ...session,
        revision: session.revision + 1,
        state: nextState,
        verifiedAt: new Date(this.#now()).toISOString(),
      });
      db.prepare("UPDATE sessions SET revision = ?, body = ? WHERE id = ?").run(
        updated.revision,
        JSON.stringify(updated),
        updated.id,
      );
      emit("session.changed", updated.projectId, summary, {
        recordId: updated.id,
        author: actor,
      });
      return updated;
    });
  }

  /**
   * Reconciles a single session against the live tmux server on its private
   * socket, distinguishing clean process exit from host reboot / missing pane.
   */
  reconcileSession(sessionId: string): TerminalSession {
    const session = this.#getSession(sessionId);
    if (TERMINAL_STATES.has(session.state)) return session;

    const identity = parseRuntimeIdentity(session.runtimeIdentity);
    if (!identity) {
      this.#leases.delete(session.id);
      return this.#transitionSession(
        session,
        "interrupted",
        "Terminal session interrupted (invalid runtime identity)",
      );
    }

    const inspected = this.#tmux.inspectSession(this.#socketDir, identity);
    if (inspected.status === "alive") {
      return session;
    }

    this.#leases.delete(session.id);
    if (inspected.status === "exited") {
      const nextState = inspected.exitCode === 0 ? "succeeded" : "failed";
      return this.#transitionSession(
        session,
        nextState,
        `Terminal process exited with code ${inspected.exitCode}`,
      );
    }

    return this.#transitionSession(
      session,
      "interrupted",
      "Terminal session interrupted (host reboot or missing session)",
    );
  }

  /** Reconciles all non-terminal sessions in SQLite on service startup. */
  reconcileAll(): TerminalSession[] {
    const active = this.#store
      .snapshot()
      .sessions.filter((s) => !TERMINAL_STATES.has(s.state));
    return active.map((s) => this.reconcileSession(s.id));
  }

  async createSession(
    actor: string,
    input: Input<"POST /sessions">,
  ): Promise<Output<"POST /sessions">> {
    const profile = resolveProfile(this.#profiles, input.profileId);

    // Pre-flight interactive Ollama model + host check outside the SQLite
    // write transaction so network I/O never holds a DB lock.
    let launchArgs: readonly string[] = profile.args;
    let launchEnv: Record<string, string> | undefined =
      profile.inheritOperatorEnv ? buildInteractiveCliEnv() : undefined;

    if (profile.requiresModel) {
      const snap = this.#store.snapshot();
      const role = snap.roles.find(
        (r) => r.id === input.roleId && r.projectId === input.projectId,
      );
      if (!role) fail("not_found", "No such role");
      const rawHost = this.#ollamaHost ?? process.env.OLLAMA_HOST;
      const checked = await checkInteractiveOllamaModel({
        host: normalizeOllamaHost(rawHost),
        model: role.model,
        fetch: this.#ollamaFetch,
      });
      launchArgs = [...profile.args, checked.model];
      launchEnv = buildInteractiveCliEnv({ OLLAMA_HOST: checked.host });
    }

    return this.#store.mutate(actor, "POST /sessions", input, (db, emit) => {
      const cwd = this.#validateLaunchTarget(
        db,
        emit,
        input.projectId,
        input.roleId,
        input.profileId,
        input.cwd,
      );
      const sessionId = randomUUID();
      const socketName = `r-${sessionId.slice(0, 8)}.sock`;
      const identity = this.#tmux.startSession({
        socketDir: this.#socketDir,
        socketName,
        sessionName: `relay-${sessionId.slice(0, 8)}`,
        cwd,
        cols: DEFAULT_COLS,
        rows: DEFAULT_ROWS,
        command: profile.command,
        args: launchArgs,
        env: launchEnv,
      });

      const record = contracts.session.parse({
        id: sessionId,
        revision: 0,
        projectId: input.projectId,
        roleId: input.roleId,
        runtimeIdentity: formatRuntimeIdentity(identity),
        cwd,
        verifiedAt: new Date(this.#now()).toISOString(),
        attachMode: "writer",
        state: "running",
      });

      try {
        db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)").run(
          record.id,
          record.projectId,
          record.roleId,
          record.revision,
          JSON.stringify(record),
        );
        emit("session.changed", record.projectId, `Terminal session started in ${cwd}`, {
          recordId: record.id,
          author: actor,
          activity: true,
        });
      } catch (error) {
        this.#tmux.killSession(this.#socketDir, identity);
        throw error;
      }
      return record;
    });
  }

  async moveSession(
    actor: string,
    input: Input<"POST /sessions/{id}/move">,
  ): Promise<Output<"POST /sessions/{id}/move">> {
    const snap = this.#store.snapshot();
    const existing = snap.sessions.find((s) => s.id === input.id);
    if (!existing) fail("not_found", "No such session");
    const role = snap.roles.find(
      (r) => r.id === existing.roleId && r.projectId === existing.projectId,
    );
    if (!role) fail("not_found", "No such role");

    const profileId =
      input.profileId ?? inferProfileIdForProvider(role.provider);
    const profile = resolveProfile(this.#profiles, profileId);

    // Pre-validate directory before entering DB write transaction.
    resolveDirectoryPath(input.cwd);

    let launchArgs: readonly string[] = profile.args;
    let launchEnv: Record<string, string> | undefined =
      profile.inheritOperatorEnv ? buildInteractiveCliEnv() : undefined;

    if (profile.requiresModel) {
      const rawHost = this.#ollamaHost ?? process.env.OLLAMA_HOST;
      const checked = await checkInteractiveOllamaModel({
        host: normalizeOllamaHost(rawHost),
        model: role.model,
        fetch: this.#ollamaFetch,
      });
      launchArgs = [...profile.args, checked.model];
      launchEnv = buildInteractiveCliEnv({ OLLAMA_HOST: checked.host });
    }

    return this.#store.mutate(
      actor,
      "POST /sessions/{id}/move",
      input,
      (db, emit) => {
        const before = this.#getSessionInDb(db, input.id);
        if (before.revision !== input.revision) {
          fail("stale_state", `Revision ${input.revision} is stale`);
        }

        const cwd = this.#validateLaunchTarget(
          db,
          emit,
          before.projectId,
          before.roleId,
          profileId,
          input.cwd,
        );

        // Start the new tmux session first so we never lose the old session if launch fails.
        const nextSessionId = randomUUID();
        const socketName = `r-${nextSessionId.slice(0, 8)}.sock`;
        const identity = this.#tmux.startSession({
          socketDir: this.#socketDir,
          socketName,
          sessionName: `relay-${nextSessionId.slice(0, 8)}`,
          cwd,
          cols: DEFAULT_COLS,
          rows: DEFAULT_ROWS,
          command: profile.command,
          args: launchArgs,
          env: launchEnv,
        });

        const nextRecord = contracts.session.parse({
          id: nextSessionId,
          revision: 0,
          projectId: before.projectId,
          roleId: before.roleId,
          runtimeIdentity: formatRuntimeIdentity(identity),
          cwd,
          verifiedAt: new Date(this.#now()).toISOString(),
          attachMode: "writer",
          state: "running",
        });

        try {
          if (!TERMINAL_STATES.has(before.state)) {
            const active = this.#attachments.get(before.id);
            if (active) {
              for (const attachment of [...active]) {
                attachment.detach();
              }
            }
            this.#leases.delete(before.id);

            const oldIdentity = parseRuntimeIdentity(before.runtimeIdentity);
            if (oldIdentity) {
              this.#tmux.killSession(this.#socketDir, oldIdentity);
            }

            const stopping = transitionProcess(before.state, "stopping");
            const cancelled = transitionProcess(stopping, "cancelled");
            const stoppedBefore = contracts.session.parse({
              ...before,
              revision: before.revision + 1,
              state: cancelled,
              verifiedAt: new Date(this.#now()).toISOString(),
            });
            db.prepare(
              "UPDATE sessions SET revision = ?, body = ? WHERE id = ?",
            ).run(
              stoppedBefore.revision,
              JSON.stringify(stoppedBefore),
              stoppedBefore.id,
            );
          }

          db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)").run(
            nextRecord.id,
            nextRecord.projectId,
            nextRecord.roleId,
            nextRecord.revision,
            JSON.stringify(nextRecord),
          );
          emit(
            "session.changed",
            nextRecord.projectId,
            `Terminal session moved to ${cwd}`,
            {
              recordId: nextRecord.id,
              author: actor,
              activity: true,
            },
          );
        } catch (error) {
          this.#tmux.killSession(this.#socketDir, identity);
          throw error;
        }
        return nextRecord;
      },
    );
  }

  attachSession(
    actor: string,
    input: Input<"POST /sessions/{id}/attach">,
  ): Output<"POST /sessions/{id}/attach"> {
    this.reconcileSession(input.id);
    return this.#store.mutate(actor, "POST /sessions/{id}/attach", input, (db) => {
      const session = this.#getSessionInDb(db, input.id);
      if (session.revision !== input.revision) {
        fail("stale_state", `Revision ${input.revision} is stale`);
      }
      if (session.state !== "running") {
        fail("stale_state", `Session is ${session.state}`);
      }
      const identity = parseRuntimeIdentity(session.runtimeIdentity);
      if (!identity) {
        fail("stale_state", "Session has no valid runtime identity");
      }
      const inspected = this.#tmux.inspectSession(this.#socketDir, identity);
      if (inspected.status !== "alive") {
        fail("stale_state", "Session is no longer running");
      }

      let lease: Lease | null = null;
      if (input.mode === "writer") {
        const existing = this.#activeLease(session.id);
        if (existing) {
          fail("stale_state", "Another writer holds the active lease");
        }
        const expiresAtMs = this.#now() + this.#leaseTtlMs;
        this.#leases.set(session.id, {
          holder: actor,
          expiresAt: expiresAtMs,
          attachmentId: null,
        });
        lease = {
          holder: actor,
          expiresAt: new Date(expiresAtMs).toISOString(),
        };
      }

      const ticket = randomUUID();
      const ticketExpiresAtMs = this.#now() + this.#ticketTtlMs;
      this.#tickets.set(ticket, {
        sessionId: session.id,
        actor,
        mode: input.mode,
        lease,
        expiresAt: ticketExpiresAtMs,
      });

      return {
        ticket,
        expiresAt: new Date(ticketExpiresAtMs).toISOString(),
        lease,
      };
    });
  }

  stopSession(
    actor: string,
    input: Input<"POST /sessions/{id}/stop">,
  ): Output<"POST /sessions/{id}/stop"> {
    return this.#store.mutate(actor, "POST /sessions/{id}/stop", input, (db, emit) => {
      const before = this.#getSessionInDb(db, input.id);
      if (before.revision !== input.revision) {
        fail("stale_state", `Revision ${input.revision} is stale`);
      }
      if (before.runtimeIdentity !== input.runtimeIdentity) {
        fail("denied_scope", "Session runtime identity mismatch");
      }
      if (TERMINAL_STATES.has(before.state)) {
        fail("stale_state", `Session is already ${before.state}`);
      }

      const active = this.#attachments.get(before.id);
      if (active) {
        for (const attachment of [...active]) {
          attachment.detach();
        }
      }
      this.#leases.delete(before.id);

      const identity = parseRuntimeIdentity(before.runtimeIdentity);
      if (identity) {
        this.#tmux.killSession(this.#socketDir, identity);
      }

      const stopping = transitionProcess(before.state, "stopping");
      const cancelled = transitionProcess(stopping, "cancelled");
      const updated = contracts.session.parse({
        ...before,
        revision: before.revision + 1,
        state: cancelled,
        verifiedAt: new Date(this.#now()).toISOString(),
      });
      db.prepare("UPDATE sessions SET revision = ?, body = ? WHERE id = ?").run(
        updated.revision,
        JSON.stringify(updated),
        updated.id,
      );
      emit("session.changed", updated.projectId, "Terminal session stopped", {
        recordId: updated.id,
        author: actor,
        activity: true,
      });
      return updated;
    });
  }

  sendInput(
    actor: string,
    input: Input<"POST /sessions/{id}/send">,
  ): Output<"POST /sessions/{id}/send"> {
    const snap = this.#store.snapshot();
    const session = snap.sessions.find((s) => s.id === input.id);
    if (!session) fail("not_found", "No such session");
    if (TERMINAL_STATES.has(session.state)) {
      fail("stale_state", `Session is ${session.state}`);
    }
    const identity = parseRuntimeIdentity(session.runtimeIdentity);
    if (!identity) {
      fail("stale_state", "Invalid session runtime identity");
    }
    const inspection = this.#tmux.inspectSession(this.#socketDir, identity);
    if (inspection.status !== "alive") {
      fail("stale_state", "Session is no longer alive");
    }
    if (!this.#tmux.sendKeys) {
      fail("unsupported", "Terminal driver does not support programmatic prompt dispatch");
    }
    this.#tmux.sendKeys(this.#socketDir, identity, input.text);
    this.#store.mutate(actor, "POST /sessions/{id}/send", input, (_, emit) => {
      emit(
        "session.changed",
        session.projectId,
        `Prompt sent to interactive session`,
        {
          recordId: session.id,
          author: actor,
          activity: true,
        },
      );
      return { sent: true, sessionId: session.id };
    });
    return { sent: true, sessionId: session.id };
  }

  openAttachment(
    sessionId: string,
    authSession: AuthSession,
    socket: WebSocket,
  ): void {
    let attached = false;
    let closed = false;
    let pty: PtyClient | null = null;
    let identity: RuntimeIdentity | null = null;
    const attachmentId = randomUUID();

    const idle = setTimeout(() => {
      if (!attached && socket.readyState === socket.OPEN) {
        socket.close(terminalClosing.invalid);
      }
    }, HANDSHAKE_TIMEOUT_MS);

    const expiry = setTimeout(
      () => {
        if (socket.readyState === socket.OPEN) {
          socket.close(terminalClosing.signedOut);
        }
      },
      Math.max(0, authSession.expiresAt - this.#now()),
    );

    const unwatch = this.#auth.onRevoke((revokedId) => {
      if (revokedId === authSession.id && socket.readyState === socket.OPEN) {
        socket.close(terminalClosing.signedOut);
      }
    });

    const cleanup = (mode?: AttachMode) => {
      if (closed) return;
      closed = true;
      clearTimeout(idle);
      clearTimeout(expiry);
      unwatch();
      if (mode === "writer") {
        this.#releaseAttachmentLease(sessionId, attachmentId);
      }
      const set = this.#attachments.get(sessionId);
      if (set) {
        for (const item of set) {
          if (item.id === attachmentId) set.delete(item);
        }
        if (set.size === 0) this.#attachments.delete(sessionId);
      }
      if (pty) {
        try {
          pty.kill();
        } catch {
          // Client already exited.
        }
        pty = null;
      }
    };

    const sendError = (code: string, message: string) => {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({ type: "error", code, message }));
      }
    };

    let currentMode: AttachMode = "viewer";

    socket.on("close", () => cleanup(currentMode));

    socket.on("message", (raw, isBinary) => {
      if (!attached) {
        if (isBinary) {
          socket.close(terminalClosing.invalid);
          return;
        }
        clearTimeout(idle);
        let parsedAttach: { ticket: string };
        try {
          parsedAttach = sockets["WS /terminal/{sessionId}"].attach.parse(
            JSON.parse(String(raw)),
          );
        } catch {
          sendError("invalid_input", "Expected attachment ticket");
          socket.close(terminalClosing.invalid);
          return;
        }

        const ticket = this.#tickets.get(parsedAttach.ticket);
        this.#tickets.delete(parsedAttach.ticket);
        if (
          !ticket ||
          ticket.sessionId !== sessionId ||
          ticket.actor !== authSession.actor ||
          ticket.expiresAt <= this.#now()
        ) {
          sendError("denied_scope", "Invalid or expired attachment ticket");
          socket.close(terminalClosing.denied);
          return;
        }

        let session: TerminalSession;
        try {
          session = this.reconcileSession(sessionId);
        } catch {
          sendError("not_found", "No such session");
          socket.close(terminalClosing.unavailable);
          return;
        }

        if (session.state !== "running") {
          sendError("stale_state", `Session is ${session.state}`);
          socket.close(terminalClosing.unavailable);
          return;
        }

        identity = parseRuntimeIdentity(session.runtimeIdentity);
        if (
          !identity ||
          this.#tmux.inspectSession(this.#socketDir, identity).status !== "alive"
        ) {
          sendError("stale_state", "Session is no longer alive");
          socket.close(terminalClosing.unavailable);
          return;
        }

        if (ticket.mode === "writer") {
          const lease = this.#activeLease(sessionId);
          if (
            !lease ||
            lease.holder !== authSession.actor ||
            lease.attachmentId !== null
          ) {
            sendError("stale_state", "Writer lease is no longer available");
            socket.close(terminalClosing.denied);
            return;
          }
          lease.attachmentId = attachmentId;
        }

        currentMode = ticket.mode;
        try {
          pty = this.#tmux.attachClient({
            socketDir: this.#socketDir,
            identity,
            cols: DEFAULT_COLS,
            rows: DEFAULT_ROWS,
            readOnly: currentMode === "viewer",
          });
        } catch (error) {
          if (currentMode === "writer") {
            this.#releaseAttachmentLease(sessionId, attachmentId);
          }
          const message =
            error instanceof Error
              ? error.message
              : "Failed to attach terminal";
          sendError("provider_unavailable", message);
          socket.close(terminalClosing.unavailable);
          return;
        }

        attached = true;
        let detachedByClient = false;

        const entry: ActiveAttachment = {
          id: attachmentId,
          mode: currentMode,
          socket,
          pty,
          detach: () => {
            detachedByClient = true;
            cleanup(currentMode);
            if (socket.readyState === socket.OPEN) socket.close(1000);
          },
        };
        let set = this.#attachments.get(sessionId);
        if (!set) {
          set = new Set();
          this.#attachments.set(sessionId, set);
        }
        set.add(entry);

        pty.onData((chunk) => {
          if (socket.readyState !== socket.OPEN) return;
          if (!this.#auth.find(authSession.id)) {
            socket.close(terminalClosing.signedOut);
            return;
          }
          if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
            socket.close(1013);
            return;
          }
          socket.send(Buffer.from(chunk, "utf8"), { binary: true });
        });

        pty.onExit(() => {
          if (closed) return;
          if (!detachedByClient) {
            try {
              const reconciled = this.reconcileSession(sessionId);
              if (
                TERMINAL_STATES.has(reconciled.state) &&
                socket.readyState === socket.OPEN
              ) {
                socket.send(
                  JSON.stringify({
                    type: "state",
                    state: reconciled.state,
                  }),
                );
              }
            } catch {
              // Session may have been deleted or store closed.
            }
          }
          cleanup(currentMode);
          if (socket.readyState === socket.OPEN) socket.close(1000);
        });

        return;
      }

      if (isBinary) {
        const lease = this.#activeLease(sessionId);
        if (
          currentMode !== "writer" ||
          !lease ||
          lease.attachmentId !== attachmentId
        ) {
          sendError("denied_scope", "Read-only or expired writer lease");
          return;
        }
        const text = Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw).toString("utf8");
        pty?.write(text);
        return;
      }

      let control: z.output<(typeof sockets)["WS /terminal/{sessionId}"]["control"]>;
      try {
        control = sockets["WS /terminal/{sessionId}"].control.parse(
          JSON.parse(String(raw)),
        );
      } catch {
        sendError("invalid_input", "Invalid terminal control frame");
        return;
      }

      if (control.type === "detach") {
        const set = this.#attachments.get(sessionId);
        const current = set
          ? [...set].find((item) => item.id === attachmentId)
          : undefined;
        current?.detach();
        return;
      }

      if (control.type === "resize") {
        const lease = this.#activeLease(sessionId);
        if (
          currentMode !== "writer" ||
          !lease ||
          lease.attachmentId !== attachmentId
        ) {
          sendError("denied_scope", "Only the active writer can resize");
          return;
        }
        if (control.cols > MAX_PTY_COLS || control.rows > MAX_PTY_ROWS) {
          sendError("invalid_input", "Terminal dimensions exceed allowed bounds");
          return;
        }
        pty?.resize(control.cols, control.rows);
        return;
      }

      if (control.type === "lease") {
        const lease = this.#activeLease(sessionId);
        if (!lease || lease.attachmentId !== attachmentId) {
          sendError("denied_scope", "No active writer lease held");
          return;
        }
        if (control.lease === null) {
          this.#leases.delete(sessionId);
          currentMode = "viewer";
          return;
        }
        if (control.lease.holder !== authSession.actor) {
          sendError("denied_scope", "Lease holder mismatch");
          return;
        }
        lease.expiresAt = this.#now() + this.#leaseTtlMs;
      }
    });
  }

  /**
   * Detaches all active client PTY attachments without killing surviving tmux
   * sessions, matching service shutdown/restart semantics.
   */
  dispose(): void {
    for (const set of this.#attachments.values()) {
      for (const attachment of [...set]) {
        attachment.detach();
      }
    }
    this.#attachments.clear();
    this.#tickets.clear();
    this.#leases.clear();
  }
}

export function createTerminalManager(
  options: TerminalManagerOptions,
): TerminalManager {
  return new TerminalManager(options);
}
