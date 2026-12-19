import { randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  attachMode,
  failure,
  lease,
  processState,
  session,
  sockets,
} from "@relay/contracts";

type Session = z.infer<typeof session>;
type Lease = z.infer<typeof lease>;
type AttachMode = z.infer<typeof attachMode>;

export interface TerminalClientHandle {
  readonly clientId: string;
  readonly sessionId: string;
  readonly mode: AttachMode;
  readonly lease: Lease | null;
}

export interface DeterministicSessionRecord {
  session: Session;
  cols: number;
  rows: number;
  readonly maxBacklogBytes: number;
  backlogChunks: Uint8Array[];
  backlogBytes: number;
  droppedBytes: number;
  decoder: TextDecoder;
  renderedText: string;
  inputLog: string[];
  clients: Map<string, TerminalClientHandle>;
}

function fail(
  code: Parameters<typeof failure.parse>[0],
  message: string,
): never {
  throw Object.assign(new Error(message), failure.parse({ code, message }));
}

/**
 * Deterministic offline terminal hub modeling session identity, duplicate
 * prevention, resize geometry, split UTF-8 decoding, bounded backlogs,
 * writer leases, detachment, process exit, and identity-checked stop.
 */
export function createDeterministicTerminalHub(options: {
  maxBacklogBytes?: number;
  leaseDurationMs?: number;
  now?: () => number;
} = {}) {
  const maxBacklogBytes = options.maxBacklogBytes ?? 64 * 1024;
  const leaseDurationMs = options.leaseDurationMs ?? 30_000;
  const now = options.now ?? Date.now;

  const sessions = new Map<string, DeterministicSessionRecord>();
  const activeKeyToId = new Map<string, string>();

  function keyFor(projectId: string, roleId: string, runtimeIdentity: string) {
    return `${projectId}::${roleId}::${runtimeIdentity}`;
  }

  function getRecord(sessionId: string): DeterministicSessionRecord {
    const rec = sessions.get(sessionId);
    if (!rec) fail("not_found", `Unknown session ${sessionId}`);
    return rec;
  }

  return {
    sessions,

    openSession(params: {
      projectId: string;
      roleId: string;
      runtimeIdentity: string;
      cols?: number;
      rows?: number;
    }): Session {
      const composite = keyFor(
        params.projectId,
        params.roleId,
        params.runtimeIdentity,
      );
      if (activeKeyToId.has(composite)) {
        fail("invalid_input", `Duplicate session for ${composite}`);
      }
      if (
        Array.from(sessions.values()).some(
          (r) => r.session.runtimeIdentity === params.runtimeIdentity,
        )
      ) {
        fail(
          "invalid_input",
          `Duplicate runtimeIdentity ${params.runtimeIdentity}`,
        );
      }

      const id = `sess-${randomUUID()}`;
      const record: DeterministicSessionRecord = {
        session: session.parse({
          id,
          revision: 0,
          projectId: params.projectId,
          roleId: params.roleId,
          runtimeIdentity: params.runtimeIdentity,
          verifiedAt: new Date(now()).toISOString(),
          attachMode: "viewer",
          state: "running",
        }),
        cols: params.cols ?? 80,
        rows: params.rows ?? 24,
        maxBacklogBytes,
        backlogChunks: [],
        backlogBytes: 0,
        droppedBytes: 0,
        decoder: new TextDecoder("utf-8", { fatal: false }),
        renderedText: "",
        inputLog: [],
        clients: new Map(),
      };
      sessions.set(id, record);
      activeKeyToId.set(composite, id);
      return structuredClone(record.session);
    },

    attach(sessionId: string, mode: AttachMode): TerminalClientHandle {
      const rec = getRecord(sessionId);
      if (rec.session.state !== "running") {
        fail("stale_state", `Cannot attach to session in state ${rec.session.state}`);
      }
      const clientId = `client-${randomUUID()}`;
      let issuedLease: Lease | null = null;
      if (mode === "writer") {
        // Supersede any existing writer lease (old writer becomes stale)
        for (const [cid, existing] of rec.clients) {
          if (existing.mode === "writer") {
            rec.clients.set(cid, {
              ...existing,
              mode: "viewer",
              lease: null,
            });
          }
        }
        issuedLease = lease.parse({
          holder: clientId,
          expiresAt: new Date(now() + leaseDurationMs).toISOString(),
        });
      }
      const handle: TerminalClientHandle = {
        clientId,
        sessionId,
        mode,
        lease: issuedLease,
      };
      rec.clients.set(clientId, handle);
      rec.session = session.parse({
        ...rec.session,
        attachMode: mode,
        revision: rec.session.revision + 1,
      });
      return handle;
    },

    writeInput(sessionId: string, clientId: string, text: string): void {
      const rec = getRecord(sessionId);
      if (rec.session.state !== "running") {
        fail("stale_state", `Session ${sessionId} is not running`);
      }
      const client = rec.clients.get(clientId);
      if (!client) {
        fail("denied_scope", "Detached or unknown client cannot write input");
      }
      if (client.mode !== "writer" || !client.lease) {
        fail("denied_scope", "Viewer client cannot write input");
      }
      if (client.lease.holder !== clientId) {
        fail("denied_scope", "Lease holder mismatch");
      }
      if (Date.parse(client.lease.expiresAt) <= now()) {
        fail("denied_scope", "Writer lease expired");
      }
      rec.inputLog.push(text);
    },

    resize(sessionId: string, cols: number, rows: number): void {
      const rec = getRecord(sessionId);
      const parsed = sockets["WS /terminal/{sessionId}"].control.safeParse({
        type: "resize",
        cols,
        rows,
      });
      if (!parsed.success || parsed.data.type !== "resize") {
        fail("invalid_input", "Invalid resize dimensions");
      }
      rec.cols = parsed.data.cols;
      rec.rows = parsed.data.rows;
    },

    emitBytes(sessionId: string, chunk: Uint8Array): void {
      const rec = getRecord(sessionId);
      const bytes = sockets["WS /terminal/{sessionId}"].bytes.parse(chunk);

      // Decode UTF-8 with stream: true so split multi-byte sequences reassemble cleanly
      rec.renderedText += rec.decoder.decode(bytes, { stream: true });

      rec.backlogChunks.push(bytes);
      rec.backlogBytes += bytes.byteLength;
      while (rec.backlogBytes > rec.maxBacklogBytes && rec.backlogChunks.length > 0) {
        const dropped = rec.backlogChunks.shift()!;
        rec.backlogBytes -= dropped.byteLength;
        rec.droppedBytes += dropped.byteLength;
      }
    },

    detach(sessionId: string, clientId: string): void {
      const rec = getRecord(sessionId);
      rec.clients.delete(clientId);
    },

    exitProcess(sessionId: string, exitCode: number): Session {
      const rec = getRecord(sessionId);
      const nextState = processState.parse(exitCode === 0 ? "succeeded" : "failed");
      rec.renderedText += rec.decoder.decode();
      rec.clients.clear();
      rec.session = session.parse({
        ...rec.session,
        state: nextState,
        revision: rec.session.revision + 1,
      });
      activeKeyToId.delete(
        keyFor(
          rec.session.projectId,
          rec.session.roleId,
          rec.session.runtimeIdentity,
        ),
      );
      return structuredClone(rec.session);
    },

    stop(sessionId: string, expectedRuntimeIdentity: string): Session {
      const rec = getRecord(sessionId);
      if (rec.session.runtimeIdentity !== expectedRuntimeIdentity) {
        fail(
          "denied_scope",
          `Runtime identity mismatch: expected ${rec.session.runtimeIdentity}, got ${expectedRuntimeIdentity}`,
        );
      }
      rec.clients.clear();
      rec.session = session.parse({
        ...rec.session,
        state: "cancelled",
        revision: rec.session.revision + 1,
      });
      activeKeyToId.delete(
        keyFor(
          rec.session.projectId,
          rec.session.roleId,
          rec.session.runtimeIdentity,
        ),
      );
      return structuredClone(rec.session);
    },
  };
}
