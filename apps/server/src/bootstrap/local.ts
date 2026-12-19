import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as contracts from "@relay/contracts";
import type { Adapter } from "@relay/contracts";
import { createServer } from "./server.ts";
import { migrations, registry } from "./registry.ts";
import { createAuth } from "../auth/index.ts";
import { createApi, type Handlers } from "../http/index.ts";
import { createMcpHandler, createMcpRoutes } from "../mcp/index.ts";
import {
  createDiscoveryHandlers,
  validateRelinkSource,
} from "../discovery/index.ts";
import { createPlannerService } from "../planner/index.ts";
import { createClaudeProvider } from "../providers/claude/index.ts";
import { createCodexProvider } from "../providers/codex/index.ts";
import { createFakeProvider } from "../providers/fake/index.ts";
import {
  createOllamaProvider,
  type OllamaProvider,
} from "../providers/ollama/index.ts";
import { createReviewService } from "../review/index.ts";
import { createRunService } from "../runs/index.ts";
import { createScheduler } from "../scheduler/index.ts";
import { fail } from "../store/errors.ts";
import { openStore } from "../store/index.ts";
import { createSummaryService } from "../summaries/index.ts";
import {
  createTerminalManager,
  createTerminalRoutes,
  DEFAULT_LAUNCH_PROFILES,
  normalizeOllamaHost,
  resolveExecutable,
  type LaunchProfile,
} from "../terminal/index.ts";
import { createWorkspaceManager } from "../workspaces/index.ts";

export interface LocalServerOptions {
  worktreesRoot?: string;
  socketDir?: string;
  profiles?: ReadonlyMap<string, LaunchProfile>;
  providers?: ReadonlyMap<string, Adapter>;
  ollama?: OllamaProvider;
  ollamaHost?: string;
  ollamaFetch?: typeof fetch;
  maxConcurrentRuns?: number;
  autoSchedule?: boolean;
  mcpToken?: string;
  mcpAllowApprovals?: boolean;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createProviderHealthCache(
  providers: ReadonlyMap<string, Adapter>,
  profiles: ReadonlyMap<string, LaunchProfile>,
  ollamaHost?: string,
  ttlMs = 5_000,
) {
  let cached: { at: number; value: contracts.Output<"GET /providers"> } | null =
    null;
  let inflight: Promise<contracts.Output<"GET /providers">> | null = null;

  return async function getProviderAvailability() {
    const now = Date.now();
    if (cached && now - cached.at < ttlMs) return cached.value;
    if (inflight) return inflight;
    inflight = Promise.all(
      [...providers.entries()].map(async ([name, adapter]) => {
        const base = await withTimeout(adapter.health(), 1500, {
          provider: name,
          available: false,
          reason: `${name} availability check timed out`,
          capabilities: {
            approval: false,
            interrupt: false,
            resume: false,
            steer: false,
            usage: false,
            interactive: false,
          },
        });
        const profile = profiles.get(name);
        const interactiveCli = profile
          ? resolveExecutable(profile.command) !== null
          : false;
        if (!interactiveCli) return base;
        if (name === "ollama" && !base.available) {
          let hostNote = "";
          try {
            const configured = ollamaHost ?? process.env.OLLAMA_HOST;
            if (configured) {
              hostNote = ` (interactive OLLAMA_HOST: ${normalizeOllamaHost(configured)})`;
            }
          } catch {
            // Keep base reason if OLLAMA_HOST is malformed
          }
          return {
            ...base,
            available: true,
            reason: `Interactive ollama CLI available${hostNote}; localhost summaries: ${base.reason ?? "unavailable"}`,
            capabilities: { ...base.capabilities, interactive: true },
          };
        }
        return {
          ...base,
          available: base.available || interactiveCli,
          capabilities: { ...base.capabilities, interactive: true },
        };
      }),
    )
      .then((value) => {
        const list = [...value];
        if (!list.some((p) => p.provider === "agy")) {
          const agyProfile = profiles.get("agy");
          const agyExec = agyProfile
            ? resolveExecutable(agyProfile.command)
            : null;
          list.push({
            provider: "agy",
            available: agyExec !== null,
            ...(agyExec === null
              ? { reason: "Antigravity (agy) CLI not found on PATH or ~/.local/bin" }
              : { reason: "Interactive Antigravity (agy) CLI available" }),
            capabilities: {
              approval: false,
              interrupt: false,
              resume: false,
              steer: false,
              usage: false,
              interactive: agyExec !== null,
            },
          });
        }
        cached = { at: Date.now(), value: list };
        return list;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}

export async function createLocalServer(
  path: string,
  handlers?: Handlers,
  options: LocalServerOptions = {},
) {
  const store = openStore(path, { migrations });
  const auth = createAuth();
  const discovery = createDiscoveryHandlers();

  let tempWorktreesRoot: string | null = null;
  const worktreesRoot =
    options.worktreesRoot ??
    (path === ":memory:"
      ? (tempWorktreesRoot = mkdtempSync(join(tmpdir(), "relay-wt-")))
      : join(dirname(path), "worktrees"));

  const workspaces = createWorkspaceManager({ store, worktreesRoot });
  workspaces.reconcile();

  const resolveAttemptCwd = (attempt: {
    workspaceId: string | null;
    roleVersion: { projectId: string };
  }) => {
    if (attempt.workspaceId) {
      const ws = workspaces.get(attempt.workspaceId);
      if (ws) return ws.path;
    }
    const proj = store
      .snapshot()
      .projects.find((p) => p.id === attempt.roleVersion.projectId);
    return proj?.source.canonicalFolder ?? process.cwd();
  };

  const ollama =
    options.ollama ??
    createOllamaProvider({
      resolvePrompt(attempt) {
        const task = store
          .snapshot()
          .tasks.find((t) => t.id === attempt.taskId);
        return task
          ? `${task.title}\nCriteria: ${task.criteria.join("; ")}`
          : attempt.taskId;
      },
    });

  const providers =
    options.providers ??
    new Map<string, Adapter>([
      ["fake", createFakeProvider()],
      ["codex", createCodexProvider({ resolveCwd: resolveAttemptCwd })],
      ["claude", createClaudeProvider({ resolveCwd: resolveAttemptCwd })],
      ["ollama", ollama],
    ]);

  const runs = createRunService({ store, workspaces, providers });
  const scheduler = createScheduler({
    store,
    runs,
    workspaces,
    providers,
    maxConcurrentRuns: options.maxConcurrentRuns,
  });
  scheduler.reconcileLostRuns({ treatAllAsOrphaned: true });

  const planner = createPlannerService({
    store,
    async generateWithProvider({ leadRole, prompt }) {
      if (leadRole.provider === "ollama") {
        try {
          const health = await withTimeout(ollama.health(), 1_500, {
            provider: "ollama",
            available: false,
            capabilities: {
              approval: false,
              interrupt: false,
              resume: false,
              steer: false,
              usage: false,
              interactive: false,
            },
          });
          if (!health.available) return null;
          const result = await withTimeout(
            ollama.generate({
              model: leadRole.model,
              prompt,
              system:
                "You are a software build planner. Return strictly valid JSON with objective, delegationMode, and steps.",
            }),
            8_000,
            null,
          );
          return result?.text ?? null;
        } catch {
          return null;
        }
      }
      return null;
    },
  });
  const review = createReviewService({ store, workspaces });
  const summaries = createSummaryService({ store, ollama });

  const profiles = options.profiles ?? DEFAULT_LAUNCH_PROFILES;
  const terminal = createTerminalManager({
    store,
    auth,
    socketDir: options.socketDir,
    profiles,
    ollamaHost: options.ollamaHost,
    ollamaFetch: options.ollamaFetch,
    resolveCwd(project, role, profileId, tx) {
      if (!project.source.canonicalFolder) {
        fail("invalid_input", "Project has no local working directory");
      }
      if (project.trust === "isolated") {
        const allocInput = {
          requestId: `term-ws-${randomUUID()}`,
          projectId: project.id,
          holder: `${role.id}:${profileId}`,
          mode: "write" as const,
        };
        const allocated = tx
          ? workspaces.allocateInTransaction(tx.db, tx.emit, allocInput)
          : workspaces.allocate("relay-terminal", allocInput);
        return {
          cwd: allocated.workspace.path,
          workspaceId: allocated.workspace.id,
        };
      }
      return { cwd: project.source.canonicalFolder };
    },
  });
  terminal.reconcileAll();

  let pumpRunning = false;
  let pumpTimer: ReturnType<typeof setInterval> | null = null;
  const triggerPump = () => {
    if (!options.autoSchedule || pumpRunning) return;
    pumpRunning = true;
    void (async () => {
      try {
        while (true) {
          const claimed = scheduler.claimNext("relay-local-worker");
          if (!claimed) break;
          await scheduler.executeClaimed(claimed);
        }
      } finally {
        pumpRunning = false;
      }
    })();
  };
  if (options.autoSchedule) {
    pumpTimer = setInterval(triggerPump, 2_000);
    pumpTimer.unref?.();
  }

  const getProviderAvailability = createProviderHealthCache(
    providers,
    profiles,
    options.ollamaHost,
  );

  const routes: Handlers = {
    "GET /providers": () => getProviderAvailability(),
    "POST /projects/{id}/plans": (input, { actor }) =>
      planner.proposePlan(actor, input),
    "POST /projects/{id}/plans/generate": (input, { actor }) =>
      planner.generatePlan(actor, input),
    "PATCH /plans/{id}": (input, { actor }) => planner.updatePlan(actor, input),
    "POST /plans/{id}/comments": (input, { actor }) =>
      planner.addComment(actor, input),
    "POST /plans/{id}/retry": (input, { actor }) =>
      planner.retryPlan(actor, input),
    "POST /plans/{id}/reject": (input, { actor }) =>
      planner.rejectPlan(actor, input),
    "POST /plans/{id}/approve": (input, { actor }) => {
      const approved = planner.approvePlan(actor, input);
      if (input.dispatch || input.sendToInteractivePanes) {
        const snap = store.snapshot();
        const readyTasks = snap.tasks.filter(
          (t) => t.planId === approved.id && t.status === "ready",
        );
        let startedAnyRun = false;
        for (const task of readyTasks) {
          if (
            input.dispatch &&
            (task.execution === "managed" || task.execution === "local")
          ) {
            try {
              runs.startRun(actor, {
                requestId: `plan-dispatch-${approved.id}-${task.id}`,
                id: task.id,
                revision: task.revision,
                execution: task.execution,
              });
              startedAnyRun = true;
            } catch {
              // Task may already be running or blocked by provider/workspace policy.
            }
          }
          if (input.sendToInteractivePanes && task.execution === "interactive") {
            const liveSession = snap.sessions.find(
              (s) =>
                s.projectId === approved.projectId &&
                s.roleId === task.owner &&
                (s.state === "running" || s.state === "waiting"),
            );
            if (liveSession) {
              const brief = `[Relay Build Plan: ${approved.objective}] Task: ${task.title} | Criteria: ${task.criteria.join("; ")} | Outputs: ${task.outputs.join(", ")}`;
              try {
                terminal.sendInput(actor, {
                  requestId: `plan-pane-${approved.id}-${task.id}`,
                  id: liveSession.id,
                  text: brief,
                });
              } catch {
                // Interactive session may not support sendKeys or exited concurrently.
              }
            }
          }
        }
        if (startedAnyRun) triggerPump();
      }
      return approved;
    },
    "POST /tasks/{id}/review": (input, { actor }) =>
      review.reviewRoute(actor, input),
    "POST /tasks/{id}/runs": (input, { actor }) => {
      const created = runs.startRun(actor, input);
      triggerPump();
      return created;
    },
    "POST /runs/{id}/actions": (input, { actor }) =>
      runs.actOnRun(actor, input),
    "GET /runs/{id}/artifacts": ({ id }) => runs.listArtifacts(id),
    "POST /decisions/{id}/resolve": async (input, { actor, store }) => {
      const resolved = store.request(
        actor,
        "POST /decisions/{id}/resolve",
        input,
      );
      const attempt = runs.findAttempt(resolved.attemptId);
      const adapter = attempt
        ? providers.get(attempt.roleVersion.provider)
        : undefined;
      if (attempt && adapter) {
        await adapter.respond(attempt, resolved).catch(() => {});
      }
      return resolved;
    },
    ...discovery,
    "POST /scans/{id}/cancel": ({ id }, ctx) => {
      discovery.cancelScan(id);
      return discovery["GET /scans/{id}"]!({ id }, ctx);
    },
    "POST /projects": (input, { actor, store }) => {
      const source = input.source;
      return store.request(actor, "POST /projects", {
        ...input,
        source: source.canonicalFolder
          ? validateRelinkSource(
              source.canonicalFolder,
              source.kind === "git" ? "git" : "auto",
            )
          : source,
      });
    },
    "PATCH /projects/{id}": (input, { actor, store }) => {
      const source = input.changes.source;
      return store.request(actor, "PATCH /projects/{id}", {
        ...input,
        changes: source?.canonicalFolder
          ? {
              ...input.changes,
              source: validateRelinkSource(
                source.canonicalFolder,
                source.kind === "git" ? "git" : "auto",
              ),
            }
          : input.changes,
      });
    },
    "DELETE /projects/{id}": (input, { actor, store }) => {
      const snap = store.snapshot();
      const target = snap.projects.find((p) => p.id === input.id);
      if (target && target.revision === input.revision) {
        const activeStates = new Set([
          "queued",
          "starting",
          "running",
          "waiting",
          "stopping",
        ]);
        for (const session of snap.sessions) {
          if (
            session.projectId === input.id &&
            activeStates.has(session.state)
          ) {
            try {
              terminal.stopSession(actor, {
                requestId: `del-proj-stop-${input.requestId}-${session.id}`,
                id: session.id,
                revision: session.revision,
                runtimeIdentity: session.runtimeIdentity,
              });
            } catch {
              // Best-effort cleanup of running terminal sessions before delete.
            }
          }
        }
      }
      return store.request(actor, "DELETE /projects/{id}", input);
    },
    "PUT /projects/{id}/layout": (input, { actor, store }) =>
      store.mutate(actor, "PUT /projects/{id}/layout", input, (db, emit) => {
        const projectRow = db
          .prepare("SELECT body FROM projects WHERE id = ?")
          .get(input.id);
        if (!projectRow) fail("not_found", "No such project");
        const existingRow = db
          .prepare("SELECT revision FROM layouts WHERE project_id = ?")
          .get(input.id);
        const currentRevision = existingRow ? Number(existingRow.revision) : 0;
        if (currentRevision !== input.revision) {
          fail("stale_state", `Revision ${input.revision} is stale`);
        }
        const next = contracts.layout.parse({
          projectId: input.id,
          revision: currentRevision + 1,
          panes: input.panes,
        });
        db.prepare(
          `INSERT INTO layouts VALUES (?, ?, ?) ON CONFLICT (project_id)
           DO UPDATE SET revision = excluded.revision, body = excluded.body`,
        ).run(next.projectId, next.revision, JSON.stringify(next));
        emit("layout.changed", next.projectId, "Terminal layout updated", {
          recordId: next.projectId,
        });
        return next;
      }),
    ...handlers,
  };
  const mcpToken =
    options.mcpToken ?? randomBytes(32).toString("base64url");
  const mcpAllowApprovals = options.mcpAllowApprovals ?? false;
  const mcpHandler = createMcpHandler({
    store,
    handlers: routes,
    terminal,
    allowApprovals: mcpAllowApprovals,
  });

  try {
    const app = await createServer("apps/web/dist", {
      ...registry.routes,
      http: createApi({ store, auth, handlers: routes }),
      terminal: createTerminalRoutes({ manager: terminal, auth }),
    });
    await app.register(createMcpRoutes({ handler: mcpHandler, token: mcpToken }));
    app.addHook("onClose", async () => {
      if (pumpTimer) clearInterval(pumpTimer);
      terminal.dispose();
      store.close();
      if (tempWorktreesRoot) {
        rmSync(tempWorktreesRoot, { recursive: true, force: true });
      }
    });
    return {
      app,
      issueCode: auth.issueCode,
      mcpToken,
      mcpAllowApprovals,
      mcpHandler,
      store,
      workspaces,
      terminal,
      runs,
      scheduler,
      providers,
      planner,
      review,
      summaries,
    };
  } catch (error) {
    terminal.dispose();
    store.close();
    if (tempWorktreesRoot) {
      rmSync(tempWorktreesRoot, { recursive: true, force: true });
    }
    throw error;
  }
}
