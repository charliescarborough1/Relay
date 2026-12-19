import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type FormEvent,
  type ReactNode,
} from "react";
import type { Snapshot, Transport } from "@relay/contracts";
import "../ui/theme.css";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon, Logo } from "../ui/icons.tsx";
import { DeleteProjectDialog } from "../import/DeleteProjectDialog.tsx";
import { getProjectActiveAgents } from "../terminals/folders.ts";
import {
  findTaskForDecision,
  findTaskRunAndAttempt,
  isProcessActive,
} from "../runs/index.ts";
import {
  PlanEditor,
  PlansPanel,
  computePlanFingerprint,
  type DelegationRecommendation,
  type PlanStepDraft,
} from "../plans/index.ts";
import { RoleFormDialog, type RoleFormValues } from "./RoleFormDialog.tsx";
import { TaskDrawer } from "./TaskDrawer.tsx";
import { FloatingToolbar } from "./FloatingToolbar.tsx";
import { UsageMeterPanel, UsageMeterToggle } from "./UsageMeterPanel.tsx";
import {
  USAGE_METER_OPEN_STORAGE_KEY,
  buildProviderUsageSummaries,
  loadStoredBoolean,
  loadStoredUsageScope,
  saveStoredBoolean,
  saveStoredUsageScope,
  type UsageScope,
} from "./usage.ts";
import { appendDroppedText, extractDroppedText } from "./bucket.ts";
import {
  PAUSED_PROJECTS_STORAGE_KEY,
  PROJECT_ORDER_STORAGE_KEY,
  TASK_STATUS_LABELS,
  YOU_OWNER,
  buildTaskTakeoverPatch,
  createRequestId,
  deriveInitialActivity,
  findLeadRole,
  formatEventActivity,
  getDraft,
  getProviderGuidance,
  loadStoredStringList,
  orderProjects,
  projectIcon,
  reorderProjectIds,
  roleIcon,
  saveStoredStringList,
  setDraft,
  taskStateIcon,
  toggleStringInList,
  type ActivityEntry,
  type Decision,
  type DraftState,
  type NavSection,
  type Project,
  type ProjectTab,
  type ProviderAvailability,
  type Role,
  type Task,
} from "./state.ts";

export interface WorkspaceSlots {
  overview?: ComponentType<import("../overview/Overview.tsx").OverviewProps>;
  terminals?: ComponentType<{
    client: Transport;
    demoMode?: boolean;
    projectId?: string | null;
    pausedProjectIds?: string[];
  }>;
}

export interface WorkspaceProps {
  client: Transport;
  terminalSlot?: ReactNode;
  renderTerminal?: (context: {
    project: Project;
    roles: Role[];
    tasks: Task[];
  }) => ReactNode;
  slots?: WorkspaceSlots;
  demoMode?: boolean;
}

export function Workspace({
  client,
  terminalSlot,
  renderTerminal,
  slots,
  demoMode = false,
}: WorkspaceProps) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [providers, setProviders] = useState<ProviderAvailability[]>([]);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [nav, setNav] = useState<NavSection>("project");
  const [tab, setTab] = useState<ProjectTab>("Work");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null,
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState<boolean>(() =>
    loadStoredBoolean(USAGE_METER_OPEN_STORAGE_KEY, false),
  );
  const [usageScope, setUsageScope] = useState<UsageScope>(() =>
    loadStoredUsageScope(),
  );
  const [completedExpanded, setCompletedExpanded] = useState(false);
  const [projectOrder, setProjectOrder] = useState<string[]>(() =>
    loadStoredStringList(PROJECT_ORDER_STORAGE_KEY),
  );
  const [pausedProjectIds, setPausedProjectIds] = useState<string[]>(() =>
    loadStoredStringList(PAUSED_PROJECTS_STORAGE_KEY),
  );
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(
    null,
  );
  const [dragOverProject, setDragOverProject] = useState<{
    id: string;
    position: "before" | "after";
  } | null>(null);
  const [composerDragOver, setComposerDragOver] = useState(false);

  const [drafts, setDrafts] = useState<Record<string, DraftState>>({});
  const [resolvingDecisionIds, setResolvingDecisionIds] = useState<
    Record<string, boolean>
  >({});

  // Modals & drawers
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [roleDialog, setRoleDialog] = useState<{
    open: boolean;
    role: Role | null;
  }>({ open: false, role: null });
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectPath, setNewProjectPath] = useState("");
  const [projectDetailsOpen, setProjectDetailsOpen] = useState(false);
  const [deleteProjectTarget, setDeleteProjectTarget] =
    useState<Project | null>(null);
  const [detailsName, setDetailsName] = useState("");
  const [detailsWhere, setDetailsWhere] = useState("");
  const [detailsNote, setDetailsNote] = useState("");

  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskOwner, setNewTaskOwner] = useState<string>(YOU_OWNER);

  const [planEditor, setPlanEditor] = useState<{
    open: boolean;
    plan: Snapshot["plans"][number] | null;
    objective: string;
  }>({ open: false, plan: null, objective: "" });
  const [backupOpen, setBackupOpen] = useState(false);
  const [staleConflict, setStaleConflict] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== "undefined" ? !navigator.onLine : false,
  );

  useEffect(() => {
    const goOnline = () => setIsOffline(false);
    const goOffline = () => setIsOffline(true);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  const refresh = useCallback(async () => {
    const [nextSnap, nextProviders] = await Promise.all([
      client.request("GET /snapshot", {}),
      client.request("GET /providers", {}).catch(() => [] as ProviderAvailability[]),
    ]);
    setSnap(nextSnap);
    setProviders(nextProviders);
    setSelectedProjectId((prev) => {
      if (prev && nextSnap.projects.some((p) => p.id === prev)) return prev;
      return nextSnap.projects[0]?.id ?? null;
    });
    return nextSnap;
  }, [client]);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | null = null;

    (async () => {
      try {
        const initial = await refresh();
        if (!active) return;
        setActivity(deriveInitialActivity(initial));
        setLoading(false);

        unsubscribe = client.subscribe(initial.cursor, (evt) => {
          if (!active) return;
          setActivity((prev) => {
            if (prev.some((item) => item.seq === evt.seq)) return prev;
            return [formatEventActivity(evt), ...prev];
          });
          void refresh().catch(() => {});
        });
      } catch (err) {
        if (!active) return;
        setError(
          err instanceof Error ? err.message : "Unable to load workspace.",
        );
        setLoading(false);
      }
    })();

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [client, refresh]);

  // Ctrl + ` toggles Terminals tab when no modal is open
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (
        roleDialog.open ||
        newProjectOpen ||
        projectDetailsOpen ||
        Boolean(deleteProjectTarget) ||
        newTaskOpen ||
        planEditor.open ||
        activeTaskId
      ) {
        return;
      }
      if (e.ctrlKey && e.code === "Backquote" && selectedProjectId) {
        e.preventDefault();
        setNav("project");
        setTab((prev) => (prev === "Terminals" ? "Work" : "Terminals"));
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyU") {
        const target = e.target as HTMLElement | null;
        const isEditable =
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);
        if (!isEditable) {
          e.preventDefault();
          setUsageOpen((prev) => {
            const next = !prev;
            saveStoredBoolean(USAGE_METER_OPEN_STORAGE_KEY, next);
            return next;
          });
        }
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [
    roleDialog.open,
    newProjectOpen,
    projectDetailsOpen,
    deleteProjectTarget,
    newTaskOpen,
    planEditor.open,
    activeTaskId,
    selectedProjectId,
  ]);

  const projects = useMemo(
    () => orderProjects(snap?.projects ?? [], projectOrder),
    [snap?.projects, projectOrder],
  );
  const pausedProjectSet = useMemo(
    () => new Set(pausedProjectIds),
    [pausedProjectIds],
  );
  const currentProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );

  const projectRoles = useMemo(
    () =>
      (snap?.roles ?? []).filter((r) => r.projectId === currentProject?.id),
    [snap?.roles, currentProject?.id],
  );

  const projectTasks = useMemo(
    () =>
      (snap?.tasks ?? []).filter((t) => t.projectId === currentProject?.id),
    [snap?.tasks, currentProject?.id],
  );

  const projectPlans = useMemo(
    () =>
      (snap?.plans ?? []).filter((p) => p.projectId === currentProject?.id),
    [snap?.plans, currentProject?.id],
  );

  const openDecisions = useMemo(
    () => (snap?.decisions ?? []).filter((d) => d.response === null),
    [snap?.decisions],
  );

  const projectDecisions = useMemo(
    () => openDecisions.filter((d) => d.projectId === currentProject?.id),
    [openDecisions, currentProject?.id],
  );

  const projectActivity = useMemo(
    () => activity.filter((a) => a.projectId === currentProject?.id),
    [activity, currentProject?.id],
  );

  const activeTask = useMemo(
    () => projectTasks.find((t) => t.id === activeTaskId) ?? null,
    [projectTasks, activeTaskId],
  );

  const leadRole = useMemo(
    () => findLeadRole(projectRoles, currentProject?.leadRoleId),
    [projectRoles, currentProject?.leadRoleId],
  );
  const activeRoleIds = useMemo(() => {
    if (!snap || !currentProject) return [];
    const active = new Set<string>();
    for (const s of snap.sessions) {
      if (
        s.projectId === currentProject.id &&
        (s.state === "running" || s.state === "waiting" || s.state === "starting")
      ) {
        active.add(s.roleId);
      }
    }
    for (const a of snap.attempts) {
      if (
        a.roleVersion.projectId === currentProject.id &&
        (a.state === "running" || a.state === "waiting" || a.state === "starting")
      ) {
        active.add(a.roleVersion.id);
      }
    }
    return [...active];
  }, [snap, currentProject]);
  const currentDraft = getDraft(drafts, currentProject?.id ?? null);

  const canScopeUsageToProject = nav === "project" && currentProject !== null;
  const effectiveUsageScope: UsageScope = canScopeUsageToProject
    ? usageScope
    : "workspace";
  const usageOverview = useMemo(
    () =>
      buildProviderUsageSummaries(snap, providers, {
        projectId:
          effectiveUsageScope === "project"
            ? (currentProject?.id ?? null)
            : null,
      }),
    [snap, providers, effectiveUsageScope, currentProject?.id],
  );

  const toggleUsageMeter = useCallback(() => {
    setUsageOpen((prev) => {
      const next = !prev;
      saveStoredBoolean(USAGE_METER_OPEN_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const handleUsageScopeChange = useCallback((next: UsageScope) => {
    setUsageScope(next);
    saveStoredUsageScope(next);
  }, []);

  const unavailableProjectRoles = useMemo(
    () =>
      projectRoles
        .map((r) => ({
          role: r,
          guidance: getProviderGuidance(providers, r.provider),
        }))
        .filter((x) => !x.guidance.available),
    [projectRoles, providers],
  );

  const selectedRouteGuidance = useMemo(() => {
    if (!currentProject) return null;
    if (currentDraft.route === YOU_OWNER) return null;
    const role =
      currentDraft.route === "auto"
        ? leadRole
        : projectRoles.find((r) => r.id === currentDraft.route);
    if (!role) return null;
    const g = getProviderGuidance(providers, role.provider);
    return g.available ? null : { role, guidance: g };
  }, [currentProject, currentDraft.route, leadRole, projectRoles, providers]);

  function selectProject(projectId: string, targetTab: ProjectTab = "Work") {
    setSelectedProjectId(projectId);
    setNav("project");
    setTab(targetTab);
    setSidebarOpen(false);
    setCompletedExpanded(false);
  }

  function togglePauseProject(projectId: string) {
    setPausedProjectIds((prev) => {
      const next = toggleStringInList(prev, projectId);
      saveStoredStringList(PAUSED_PROJECTS_STORAGE_KEY, next);
      return next;
    });
  }

  function handleDropProject(
    targetId: string,
    position: "before" | "after",
    droppedId?: string,
  ) {
    const sourceId = droppedId || draggingProjectId;
    setDraggingProjectId(null);
    setDragOverProject(null);
    if (!sourceId || sourceId === targetId) return;
    setProjectOrder((prev) => {
      const next = reorderProjectIds(
        snap?.projects ?? [],
        prev,
        sourceId,
        targetId,
        position,
      );
      saveStoredStringList(PROJECT_ORDER_STORAGE_KEY, next);
      return next;
    });
  }

  async function runMutation(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setStaleConflict(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code)
          : "";
      const message =
        err instanceof Error ? err.message : "Operation failed.";
      if (
        code === "stale_state" ||
        code === "cursor_expired" ||
        /stale|conflict|revision/i.test(message)
      ) {
        setStaleConflict(
          "This view is out of date with newer changes. Reload the latest snapshot before retrying.",
        );
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleChangeProjectTrust(
    trust: Project["trust"],
  ) {
    if (!currentProject || currentProject.trust === trust) return;
    await runMutation(async () => {
      await client.request("PATCH /projects/{id}", {
        requestId: createRequestId("trust"),
        id: currentProject.id,
        revision: currentProject.revision,
        changes: { trust },
      });
    });
  }

  async function handleCreateProject(e: FormEvent) {
    e.preventDefault();
    const name = newProjectName.trim();
    const path = newProjectPath.trim();
    if (!name) return;
    await runMutation(async () => {
      const created = await client.request("POST /projects", {
        requestId: createRequestId("proj"),
        name,
        source: path
          ? {
              kind: "folder",
              canonicalFolder: path,
              repoIdentity: null,
              available: true,
            }
          : {
              kind: "manual",
              canonicalFolder: null,
              repoIdentity: null,
              available: true,
            },
      });
      setNewProjectName("");
      setNewProjectPath("");
      setNewProjectOpen(false);
      selectProject(created.id, "Work");
    });
  }

  function openProjectDetails() {
    if (!currentProject) return;
    setDetailsName(currentProject.name);
    setDetailsWhere(
      currentProject.source.canonicalFolder ??
        currentProject.source.url ??
        "",
    );
    setDetailsNote(currentProject.manualNote);
    setProjectDetailsOpen(true);
  }

  async function handleSaveProjectDetails(e: FormEvent) {
    e.preventDefault();
    if (!currentProject) return;
    const name = detailsName.trim();
    if (!name) return;
    await runMutation(async () => {
      await client.request("PATCH /projects/{id}", {
        requestId: createRequestId("proj-edit"),
        id: currentProject.id,
        revision: currentProject.revision,
        changes: {
          name,
          manualNote: detailsNote.trim(),
        },
      });
      setProjectDetailsOpen(false);
    });
  }

  async function handleSaveRole(values: RoleFormValues) {
    if (!currentProject) return;
    await runMutation(async () => {
      if (roleDialog.role) {
        await client.request("PATCH /roles/{id}", {
          requestId: createRequestId("role-edit"),
          id: roleDialog.role.id,
          revision: roleDialog.role.revision,
          changes: {
            name: values.name,
            provider: values.provider,
            model: values.model,
            instructions: values.instructions,
            execution: values.execution,
            limits: { seconds: values.seconds, turns: values.turns },
          },
        });
      } else {
        await client.request("POST /projects/{id}/roles", {
          requestId: createRequestId("role-add"),
          id: currentProject.id,
          role: {
            name: values.name,
            provider: values.provider,
            model: values.model,
            instructions: values.instructions,
            execution: values.execution,
            policy: [],
            limits: { seconds: values.seconds, turns: values.turns },
            capabilities: {
              approval: values.provider !== "manual",
              interrupt: true,
              resume: false,
              steer: false,
              usage: false,
              interactive: values.execution === "interactive",
            },
          },
        });
      }
      setRoleDialog({ open: false, role: null });
    });
  }

  async function createDirectTask(title: string, ownerId: string) {
    if (!currentProject) return;
    const role = projectRoles.find((r) => r.id === ownerId);
    const execution =
      ownerId === YOU_OWNER ? "manual" : (role?.execution ?? "managed");
    await runMutation(async () => {
      const created = await client.request("POST /projects/{id}/tasks", {
        requestId: createRequestId("task"),
        id: currentProject.id,
        task: {
          id: createRequestId("t"),
          title,
          owner: ownerId,
          criteria: ["Complete task and record outcome"],
          predecessors: [],
          scope: [],
          outputs: ["summary"],
        },
        execution,
        status: "ready",
      });
      setActiveTaskId(created.id);
    });
  }

  async function handleSetLeadRole(roleId: string) {
    if (!currentProject) return;
    await runMutation(async () => {
      await client.request("PATCH /projects/{id}", {
        requestId: createRequestId("lead"),
        id: currentProject.id,
        revision: currentProject.revision,
        changes: { leadRoleId: roleId },
      });
    });
  }

  async function openPlanProposal(objective: string) {
    if (!currentProject) return;
    const trimmed = objective.trim();
    if (!trimmed) {
      setPlanEditor({ open: true, plan: null, objective: "" });
      return;
    }
    try {
      setBusy(true);
      setError(null);
      const generated = await client.request("POST /projects/{id}/plans/generate", {
        requestId: createRequestId("plan-gen"),
        id: currentProject.id,
        objective: trimmed,
        leadRoleId: leadRole?.id,
        delegationMode: "auto",
      });
      await refresh();
      setPlanEditor({
        open: true,
        plan: generated,
        objective: generated.objective,
      });
    } catch {
      // Fallback for minimal/fake transports that do not implement /plans/generate
      setPlanEditor({
        open: true,
        plan: null,
        objective: trimmed,
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitComposer() {
    if (!currentProject) return;
    const text = currentDraft.text.trim();
    if (!text) return;

    if (currentDraft.route === "auto") {
      await openPlanProposal(text);
      return;
    }

    const owner = currentDraft.route;
    setDrafts((prev) => setDraft(prev, currentProject.id, { text: "" }));
    await createDirectTask(text, owner);
  }

  async function handleSavePlanDraft(payload: {
    plan?: Snapshot["plans"][number] | null;
    objective: string;
    steps: PlanStepDraft[];
    leadRoleId?: string | null;
    delegationMode?: "single" | "parallel";
    recommendation?: DelegationRecommendation;
  }) {
    if (!currentProject) return;
    await runMutation(async () => {
      if (payload.plan) {
        await client.request("PATCH /plans/{id}", {
          requestId: createRequestId("plan-edit"),
          id: payload.plan.id,
          revision: payload.plan.revision,
          objective: payload.objective,
          steps: payload.steps,
          leadRoleId: payload.leadRoleId,
          delegationMode: payload.delegationMode,
          recommendation: payload.recommendation,
        });
      } else {
        await client.request("POST /projects/{id}/plans", {
          requestId: createRequestId("plan"),
          id: currentProject.id,
          objective: payload.objective,
          steps: payload.steps,
          leadRoleId: payload.leadRoleId,
          delegationMode: payload.delegationMode,
          recommendation: payload.recommendation,
        });
      }
      setDrafts((prev) => setDraft(prev, currentProject.id, { text: "" }));
      setPlanEditor({ open: false, plan: null, objective: "" });
    });
  }

  async function handleAddPlanComment(
    plan: Snapshot["plans"][number],
    body: string,
  ) {
    await runMutation(async () => {
      await client.request("POST /plans/{id}/comments", {
        requestId: createRequestId("plan-cmt"),
        id: plan.id,
        revision: plan.revision,
        body,
      });
    });
  }

  async function handleRetryPlan(payload: {
    plan?: Snapshot["plans"][number] | null;
    objective: string;
    feedback?: string;
    delegationMode?: "auto" | "single" | "parallel";
    leadRoleId?: string;
  }) {
    if (!currentProject) return;
    await runMutation(async () => {
      let updated: Snapshot["plans"][number];
      if (payload.plan) {
        updated = await client.request("POST /plans/{id}/retry", {
          requestId: createRequestId("plan-retry"),
          id: payload.plan.id,
          revision: payload.plan.revision,
          feedback: payload.feedback,
          delegationMode: payload.delegationMode ?? "auto",
          leadRoleId: payload.leadRoleId,
        });
      } else {
        updated = await client.request("POST /projects/{id}/plans/generate", {
          requestId: createRequestId("plan-gen"),
          id: currentProject.id,
          objective: payload.objective,
          feedback: payload.feedback,
          delegationMode: payload.delegationMode ?? "auto",
          leadRoleId: payload.leadRoleId ?? leadRole?.id,
        });
      }
      if (planEditor.open) {
        setPlanEditor({
          open: true,
          plan: updated,
          objective: updated.objective,
        });
      }
    });
  }

  async function handleApproveEditedPlan(payload: {
    plan?: Snapshot["plans"][number] | null;
    objective: string;
    steps: PlanStepDraft[];
    fingerprint: string;
    leadRoleId?: string | null;
    delegationMode?: "single" | "parallel";
    recommendation?: DelegationRecommendation;
    dispatch?: boolean;
    sendToInteractivePanes?: boolean;
  }) {
    if (!currentProject) return;
    await runMutation(async () => {
      let targetPlan = payload.plan;
      if (targetPlan) {
        targetPlan = await client.request("PATCH /plans/{id}", {
          requestId: createRequestId("plan-edit"),
          id: targetPlan.id,
          revision: targetPlan.revision,
          objective: payload.objective,
          steps: payload.steps,
          leadRoleId: payload.leadRoleId,
          delegationMode: payload.delegationMode,
          recommendation: payload.recommendation,
        });
      } else {
        targetPlan = await client.request("POST /projects/{id}/plans", {
          requestId: createRequestId("plan"),
          id: currentProject.id,
          objective: payload.objective,
          steps: payload.steps,
          leadRoleId: payload.leadRoleId,
          delegationMode: payload.delegationMode,
          recommendation: payload.recommendation,
        });
      }
      await client.request("POST /plans/{id}/approve", {
        requestId: createRequestId("plan-ok"),
        id: targetPlan.id,
        revision: targetPlan.revision,
        fingerprint: payload.fingerprint,
        dispatch: payload.dispatch ?? true,
        sendToInteractivePanes: payload.sendToInteractivePanes ?? true,
      });
      setDrafts((prev) => setDraft(prev, currentProject.id, { text: "" }));
      setPlanEditor({ open: false, plan: null, objective: "" });
    });
  }

  async function handleRejectPlan(plan?: Snapshot["plans"][number] | null) {
    setPlanEditor({ open: false, plan: null, objective: "" });
    if (!plan) return;
    try {
      await runMutation(async () => {
        await client.request("POST /plans/{id}/reject", {
          requestId: createRequestId("plan-rej"),
          id: plan.id,
          revision: plan.revision,
        });
      });
    } catch {
      // Fallback for minimal transports without /plans/{id}/reject
      setActivity((prev) => [
        {
          id: createRequestId("plan-rej"),
          actor: "You",
          summary: `Rejected plan “${plan.objective}” (no jobs started)`,
          projectId: plan.projectId,
          at: new Date().toISOString(),
        },
        ...prev,
      ]);
    }
  }

  async function handleResolveDecision(
    decision: Decision,
    response: "grant" | "deny",
  ) {
    if (decision.response !== null || resolvingDecisionIds[decision.id]) {
      return;
    }
    setResolvingDecisionIds((prev) => ({ ...prev, [decision.id]: true }));
    await runMutation(async () => {
      await client.request("POST /decisions/{id}/resolve", {
        requestId: createRequestId("dec"),
        id: decision.id,
        revision: decision.revision,
        attemptId: decision.attemptId,
        actionDigest: decision.actionDigest,
        response,
      });
    });
  }

  async function handleChangeTaskOwner(task: Task, ownerId: string) {
    await runMutation(async () => {
      await client.request("PATCH /tasks/{id}", {
        requestId: createRequestId("owner"),
        id: task.id,
        revision: task.revision,
        changes: { owner: ownerId },
      });
    });
  }

  async function handleTakeOverTask(task: Task) {
    await runMutation(async () => {
      const { run } = findTaskRunAndAttempt(
        task,
        snap?.runs ?? [],
        snap?.attempts ?? [],
      );
      if (run && isProcessActive(run.state)) {
        await client.request("POST /runs/{id}/actions", {
          requestId: createRequestId("takeover-run"),
          id: run.id,
          revision: run.revision,
          action: "takeover",
          context: "User took over task",
        });
      }
      await client.request(
        "PATCH /tasks/{id}",
        buildTaskTakeoverPatch(task, createRequestId("takeover")),
      );
    });
  }

  async function handleReturnTaskToLead(task: Task) {
    if (!leadRole) return;
    await runMutation(async () => {
      await client.request("PATCH /tasks/{id}", {
        requestId: createRequestId("return-lead"),
        id: task.id,
        revision: task.revision,
        changes: { owner: leadRole.id },
      });
      await client.request("POST /tasks/{id}/messages", {
        requestId: createRequestId("return-msg"),
        id: task.id,
        audience: leadRole.id,
        body: "Returned task to project lead for coordination.",
      });
    });
  }

  async function handleChangeTaskStatus(task: Task, next: Task["status"]) {
    if (next === "accepted") {
      await runMutation(async () => {
        await client.request("POST /tasks/{id}/review", {
          requestId: createRequestId("complete"),
          id: task.id,
          revision: task.revision,
          result: "accept",
          evidence: ["Completed by owner"],
        });
      });
      return;
    }
    await runMutation(async () => {
      await client.request("PATCH /tasks/{id}", {
        requestId: createRequestId("status"),
        id: task.id,
        revision: task.revision,
        changes: { status: next },
      });
    });
  }

  async function handleReviewTask(task: Task, result: "accept" | "changes") {
    await runMutation(async () => {
      await client.request("POST /tasks/{id}/review", {
        requestId: createRequestId("review"),
        id: task.id,
        revision: task.revision,
        result,
        evidence: [
          result === "accept" ? "Approved in workspace" : "Changes requested",
        ],
      });
    });
  }

  async function handleSendMessage(task: Task, body: string) {
    await runMutation(async () => {
      await client.request("POST /tasks/{id}/messages", {
        requestId: createRequestId("msg"),
        id: task.id,
        audience: task.owner,
        body,
      });
    });
  }

  const renderOwnerName = (ownerId: string) => {
    if (ownerId === YOU_OWNER) return "You";
    return projectRoles.find((r) => r.id === ownerId)?.name ?? ownerId;
  };

  const renderOwnerIcon = (ownerId: string) => {
    if (ownerId === YOU_OWNER) return "person" as const;
    const role = projectRoles.find((r) => r.id === ownerId);
    return role ? roleIcon(role.name) : ("person" as const);
  };

  const openTasks = projectTasks.filter(
    (t) => t.status !== "accepted" && t.status !== "cancelled",
  );
  const completedTasks = projectTasks.filter((t) => t.status === "accepted");

  const OverviewSlot = slots?.overview;
  const TerminalsSlot = slots?.terminals;

  const isGlobalPage = nav === "inbox" || nav === "all";
  const showComposer =
    nav === "project" && tab === "Work" && currentProject !== null;

  return (
    <div className="relay-shell">
      <aside className={sidebarOpen ? "relay-side open" : "relay-side"}>
        <div className="relay-brand">
          <Logo />
          Relay
        </div>

        <button
          type="button"
          className={nav === "all" ? "on" : ""}
          onClick={() => {
            setNav("all");
            setSidebarOpen(false);
          }}
        >
          <Icon name="all" />
          All projects
        </button>

        <button
          type="button"
          className={nav === "inbox" ? "on" : ""}
          onClick={() => {
            setNav("inbox");
            setSidebarOpen(false);
          }}
        >
          <Icon name="inbox" />
          Inbox
          {openDecisions.length > 0 && (
            <span className="relay-counter">{openDecisions.length}</span>
          )}
        </button>

        <div className="relay-sidehead">
          Projects
          <button
            type="button"
            aria-label="New project"
            className="relay-icon relay-push"
            onClick={() => setNewProjectOpen(true)}
          >
            <Icon name="plus" />
          </button>
        </div>

        {projects.map((p) => {
          const activeAgents = getProjectActiveAgents(snap, p.id);
          const isPaused = pausedProjectSet.has(p.id);
          const isSelected = nav === "project" && p.id === currentProject?.id;
          const isDragging = draggingProjectId === p.id;
          const dropPos =
            dragOverProject?.id === p.id ? dragOverProject.position : null;
          const activeLabel = activeAgents
            .map((a) => `${a.roleName} (${a.provider})`)
            .join(", ");
          const itemClasses = [
            "relay-side-project",
            isSelected ? "on" : "",
            isPaused ? "paused" : "",
            isDragging ? "dragging" : "",
            dropPos === "before" ? "drop-before" : "",
            dropPos === "after" ? "drop-after" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <div
              key={p.id}
              className={itemClasses}
              draggable
              data-project-id={p.id}
              data-paused={isPaused ? "true" : "false"}
              onDragStart={(e) => {
                setDraggingProjectId(p.id);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", p.id);
              }}
              onDragOver={(e) => {
                if (!draggingProjectId || draggingProjectId === p.id) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                const rect = e.currentTarget.getBoundingClientRect();
                const position =
                  e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                setDragOverProject((prev) =>
                  prev?.id === p.id && prev.position === position
                    ? prev
                    : { id: p.id, position },
                );
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDragOverProject((prev) =>
                    prev?.id === p.id ? null : prev,
                  );
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                const droppedId = e.dataTransfer.getData("text/plain");
                const rect = e.currentTarget.getBoundingClientRect();
                const position =
                  e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                handleDropProject(p.id, position, droppedId);
              }}
              onDragEnd={() => {
                setDraggingProjectId(null);
                setDragOverProject(null);
              }}
            >
              <span
                className="relay-drag-handle"
                aria-hidden="true"
                title="Drag to reorder"
              >
                <Icon name="grip" />
              </span>
              <button
                type="button"
                className="relay-side-project-btn"
                title={
                  isPaused
                    ? `${p.name} — Paused (folder badges hidden in terminals)`
                    : activeAgents.length > 0
                      ? `${p.name} — Active agents in folder: ${activeLabel}`
                      : p.name
                }
                onClick={() => selectProject(p.id, "Work")}
              >
                <span className="relay-folder-icon-wrap">
                  <Icon name={projectIcon(p)} />
                  {activeAgents.length > 0 && !isPaused && (
                    <span
                      className="relay-folder-agent-dot"
                      aria-hidden="true"
                    />
                  )}
                </span>
                <span className="relay-ellipsis">{p.name}</span>
              </button>
              {activeAgents.length > 0 && !isPaused && (
                <span
                  className="relay-agent-active-pill"
                  aria-label={`${activeAgents.length} active agent${activeAgents.length === 1 ? "" : "s"}`}
                >
                  <Icon name="term" />
                  {activeAgents.length}
                </span>
              )}
              <button
                type="button"
                className="relay-side-pause-btn"
                aria-label={isPaused ? `Resume ${p.name}` : `Pause ${p.name}`}
                aria-pressed={isPaused}
                title={
                  isPaused
                    ? "Resume folder badges over terminals"
                    : "Pause folder badges over terminals"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  togglePauseProject(p.id);
                }}
              >
                <Icon name={isPaused ? "play" : "pause"} />
              </button>
            </div>
          );
        })}

        <div className="relay-bottom">
          <button
            type="button"
            onClick={() => {
              setBackupOpen(true);
              setSidebarOpen(false);
            }}
          >
            <Icon name="review" />
            Backup &amp; restore
          </button>
          <div className="relay-identity relay-flex">
            <span className="relay-initials">Y</span>
            <div>
              You
              <small style={{ display: "block" }}>Local workspace</small>
            </div>
          </div>
        </div>
      </aside>

      <div
        className="relay-shade"
        onClick={() => setSidebarOpen(false)}
        aria-hidden="true"
      />

      <main className="relay-main">
        <div className="relay-bar">
          <button
            type="button"
            aria-label="Toggle sidebar"
            className="relay-icon relay-mobile"
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <Icon name="menu" />
          </button>
          <span className="muted relay-desktop">Workspace</span>
          <Icon name="next" className="muted relay-desktop" />
          {isGlobalPage ? (
            <span>{nav === "inbox" ? "Inbox" : "All projects"}</span>
          ) : currentProject ? (
            <>
              <Icon name={projectIcon(currentProject)} />
              <span className="relay-ellipsis">{currentProject.name}</span>
            </>
          ) : (
            <span className="muted">No project selected</span>
          )}
          <span className="relay-push">
            <UsageMeterToggle
              open={usageOpen}
              overview={usageOverview}
              onToggle={toggleUsageMeter}
            />
          </span>
          <span className="relay-mode-pill">
            <i className={demoMode ? "relay-dot" : "relay-dot live"} />
            {demoMode ? "Fixture demo" : "Local workspace"}
          </span>
        </div>

        <UsageMeterPanel
          open={usageOpen}
          overview={usageOverview}
          scope={effectiveUsageScope}
          canScopeToProject={canScopeUsageToProject}
          projectName={currentProject?.name ?? null}
          onScopeChange={handleUsageScopeChange}
          onClose={toggleUsageMeter}
        />

        <div className="relay-scroll">
          <div
            className={
              nav === "project" && tab === "Terminals"
                ? "relay-content termview"
                : "relay-content relay-wrap"
            }
          >
            {isOffline && (
              <div className="relay-notice warn" role="status">
                <Icon name="question" />
                <div className="relay-grow">
                  <strong>Offline</strong>
                  <p>
                    Local connection appears offline. Reconnect and reload to
                    sync latest changes.
                  </p>
                </div>
                <button
                  type="button"
                  className="relay-outline"
                  onClick={() => void refresh().catch(() => {})}
                >
                  Retry connection
                </button>
              </div>
            )}

            {staleConflict && (
              <div className="relay-notice warn" role="alert">
                <Icon name="reset" />
                <div className="relay-grow">
                  <strong>Stale data conflict</strong>
                  <p>{staleConflict}</p>
                </div>
                <button
                  type="button"
                  className="relay-primary"
                  onClick={() => {
                    setStaleConflict(null);
                    void refresh().catch(() => {});
                  }}
                >
                  Reload latest snapshot
                </button>
              </div>
            )}

            {error && (
              <div className="relay-notice error" role="alert">
                <Icon name="question" />
                <div className="relay-grow">
                  <strong>Action could not be completed</strong>
                  <p>{error}</p>
                </div>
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

            {loading ? (
              <p className="relay-empty">Loading workspace…</p>
            ) : nav === "all" ? (
              OverviewSlot ? (
                <OverviewSlot
                  client={client}
                  onOpenProject={(id) => selectProject(id)}
                  onOpenTerminals={(id) => selectProject(id, "Terminals")}
                  onProjectDeleted={() => {
                    void refresh();
                  }}
                />
              ) : (
                <div>
                  <div className="relay-heading">
                    <h1>All projects</h1>
                    <button
                      type="button"
                      className="relay-outline"
                      onClick={() => setNewProjectOpen(true)}
                    >
                      <Icon name="plus" />
                      New project
                    </button>
                  </div>
                  {projects.length === 0 ? (
                    <p className="relay-empty">
                      No projects yet. Add a project to start tracking work.
                    </p>
                  ) : (
                    <div className="relay-list">
                      {projects.map((p) => {
                        const count = (snap?.tasks ?? []).filter(
                          (t) => t.projectId === p.id,
                        ).length;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            className="relay-row"
                            onClick={() => selectProject(p.id, "Work")}
                          >
                            <Icon name={projectIcon(p)} />
                            <span className="relay-grow">
                              {p.name}
                              <small style={{ display: "block" }}>
                                {p.manualNote ||
                                  p.source.canonicalFolder ||
                                  p.source.url ||
                                  "No location linked"}
                              </small>
                            </span>
                            <span className="relay-state">{count} tasks</span>
                            <Icon name="next" />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )
            ) : nav === "inbox" ? (
              <div>
                <div className="relay-heading">
                  <h1>Inbox</h1>
                </div>
                {openDecisions.length === 0 ? (
                  <p className="relay-empty">No decisions waiting for you.</p>
                ) : (
                  <div className="relay-list">
                    {openDecisions.map((d) => {
                      const proj = projects.find((p) => p.id === d.projectId);
                      const linkedTask = findTaskForDecision(
                        d,
                        snap?.attempts ?? [],
                        snap?.tasks ?? [],
                      );
                      return (
                        <button
                          key={d.id}
                          type="button"
                          className="relay-row"
                          onClick={() => {
                            selectProject(d.projectId, "Work");
                            if (linkedTask) setActiveTaskId(linkedTask.id);
                          }}
                        >
                          <Icon name="question" className="working" />
                          <span className="relay-grow">
                            {proj?.name ?? d.projectId} · {d.actionDigest}
                            {linkedTask ? ` (${linkedTask.title})` : ""}
                          </span>
                          <Icon name="next" />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : !currentProject ? (
              <div>
                <div className="relay-heading">
                  <h1>Relay</h1>
                  <button
                    type="button"
                    className="relay-outline"
                    onClick={() => setNewProjectOpen(true)}
                  >
                    <Icon name="plus" />
                    New project
                  </button>
                </div>
                <p className="relay-empty">
                  No projects found in this workspace. Create a project to get
                  started.
                </p>
              </div>
            ) : (
              <>
                {tab !== "Terminals" && (
                  <div className="relay-heading">
                    <h1 className="relay-ellipsis">{currentProject.name}</h1>
                    {tab === "Team" && (
                      <button
                        type="button"
                        className="relay-outline"
                        onClick={() => setRoleDialog({ open: true, role: null })}
                      >
                        <Icon name="plus" />
                        Add role
                      </button>
                    )}
                    {tab === "Work" && (
                      <button
                        type="button"
                        className="relay-outline"
                        onClick={() => {
                          setNewTaskOwner(projectRoles[0]?.id ?? YOU_OWNER);
                          setNewTaskOpen(true);
                        }}
                      >
                        <Icon name="plus" />
                        New task
                      </button>
                    )}
                  </div>
                )}

                <div className="relay-tabs" role="tablist">
                  {(["Work", "Team", "Activity", "Terminals"] as const).map(
                    (t) => {
                      const activeProjectAgents =
                        t === "Terminals" && currentProject
                          ? getProjectActiveAgents(snap, currentProject.id)
                          : [];
                      return (
                        <button
                          key={t}
                          type="button"
                          role="tab"
                          aria-selected={tab === t}
                          className={tab === t ? "on" : ""}
                          onClick={() => setTab(t)}
                        >
                          {t === "Terminals" && (
                            <span className="relay-folder-icon-wrap">
                              <Icon name="term" />
                              {activeProjectAgents.length > 0 && (
                                <span
                                  className="relay-folder-agent-dot"
                                  aria-hidden="true"
                                />
                              )}
                            </span>
                          )}
                          {t}
                          {t === "Team" && (
                            <span className="relay-counter">
                              {projectRoles.length}
                            </span>
                          )}
                          {t === "Terminals" && activeProjectAgents.length > 0 && (
                            <span
                              className="relay-agent-active-pill"
                              title={activeProjectAgents
                                .map((a) => `${a.roleName} (${a.provider})`)
                                .join(", ")}
                            >
                              {activeProjectAgents.length}
                            </span>
                          )}
                        </button>
                      );
                    },
                  )}
                </div>

                {tab === "Work" && (
                  <>
                    <div className="relay-reference">
                      <div className="relay-grow">
                        {currentProject.manualNote ? (
                          <b>{currentProject.manualNote}</b>
                        ) : (
                          <span className="muted">No next-step note yet</span>
                        )}
                        {(currentProject.source.canonicalFolder ||
                          currentProject.source.url) && (
                          <small>
                            {currentProject.source.canonicalFolder ??
                              currentProject.source.url}
                            {!currentProject.source.available &&
                              " (folder unavailable)"}
                          </small>
                        )}
                      </div>
                      <label
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          fontSize: 13,
                          color: "var(--muted)",
                        }}
                      >
                        <span>Trust</span>
                        <select
                          aria-label="Project trust"
                          className="relay-field"
                          value={currentProject.trust}
                          disabled={busy}
                          onChange={(e) =>
                            void handleChangeProjectTrust(
                              e.target.value as Project["trust"],
                            )
                          }
                        >
                          <option value="metadata">Metadata only</option>
                          <option value="read">Read-only</option>
                          <option value="isolated">Isolated worktree</option>
                        </select>
                      </label>
                      <button
                        type="button"
                        className="relay-icon"
                        aria-label="Edit project details"
                        onClick={openProjectDetails}
                      >
                        <Icon name="edit" />
                      </button>
                    </div>

                    {projectDecisions.length > 0 && (
                      <section className="relay-section">
                        <h3>
                          Needs your input{" "}
                          <span className="relay-counter">
                            {projectDecisions.length}
                          </span>
                        </h3>
                        {projectDecisions.map((d) => {
                          const linkedTask = findTaskForDecision(
                            d,
                            snap?.attempts ?? [],
                            snap?.tasks ?? [],
                          );
                          const decisionLocked =
                            busy ||
                            d.response !== null ||
                            Boolean(resolvingDecisionIds[d.id]);
                          return (
                            <div key={d.id} className="relay-question">
                              <Icon name="question" />
                              <div className="relay-grow">
                                <b>{d.actionDigest}</b>
                                <p>
                                  Scope: {d.scope.join(", ") || "project"} ·
                                  Attempt {d.attemptId}
                                </p>
                                <div className="relay-actions">
                                  <button
                                    type="button"
                                    className="relay-primary"
                                    disabled={decisionLocked}
                                    onClick={() =>
                                      handleResolveDecision(d, "grant")
                                    }
                                  >
                                    Grant
                                  </button>
                                  <button
                                    type="button"
                                    className="relay-outline"
                                    disabled={decisionLocked}
                                    onClick={() =>
                                      handleResolveDecision(d, "deny")
                                    }
                                  >
                                    Deny
                                  </button>
                                  {linkedTask && (
                                    <button
                                      type="button"
                                      className="relay-outline"
                                      onClick={() =>
                                        setActiveTaskId(linkedTask.id)
                                      }
                                    >
                                      View task: {linkedTask.title}
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </section>
                    )}

                    <PlansPanel
                      plans={projectPlans}
                      roles={projectRoles}
                      busy={busy}
                      onEditPlan={(p) =>
                        setPlanEditor({
                          open: true,
                          plan: p,
                          objective: p.objective,
                        })
                      }
                      onAddComment={handleAddPlanComment}
                      onRetryPlan={(p, opts) =>
                        handleRetryPlan({
                          plan: p,
                          objective: p.objective,
                          feedback: opts?.feedback,
                          delegationMode: opts?.delegationMode,
                        })
                      }
                      onApprovePlan={async (p) => {
                        const fp = computePlanFingerprint(
                          p.objective,
                          p.steps,
                        );
                        await runMutation(async () => {
                          await client.request("POST /plans/{id}/approve", {
                            requestId: createRequestId("plan-ok"),
                            id: p.id,
                            revision: p.revision,
                            fingerprint: fp,
                            dispatch: true,
                            sendToInteractivePanes: true,
                          });
                        });
                      }}
                      onRejectPlan={handleRejectPlan}
                    />

                    <section className="relay-section">
                      <h3>
                        Open tasks{" "}
                        <span className="relay-counter">{openTasks.length}</span>
                      </h3>
                      <div className="relay-list">
                        {openTasks.length === 0 ? (
                          <p className="relay-empty">
                            No open tasks. Send an objective to your lead or
                            assign a task directly.
                          </p>
                        ) : (
                          openTasks.map((t) => {
                            const { icon, tone } = taskStateIcon(t.status);
                            return (
                              <button
                                key={t.id}
                                type="button"
                                className="relay-row"
                                onClick={() => setActiveTaskId(t.id)}
                              >
                                <Icon name={icon} className={tone} />
                                <span className="relay-grow">{t.title}</span>
                                <span className="relay-owner">
                                  <Icon name={renderOwnerIcon(t.owner)} />
                                  <span className="relay-ellipsis">
                                    {renderOwnerName(t.owner)}
                                  </span>
                                </span>
                                <span className={`relay-state ${tone}`}>
                                  {TASK_STATUS_LABELS[t.status]}
                                </span>
                                <Icon name="next" />
                              </button>
                            );
                          })
                        )}
                      </div>
                    </section>

                    {completedTasks.length > 0 && (
                      <section className="relay-section">
                        <button
                          type="button"
                          className="relay-fold"
                          onClick={() => setCompletedExpanded((v) => !v)}
                        >
                          <Icon
                            name={completedExpanded ? "down" : "next"}
                          />
                          Completed{" "}
                          <span className="relay-counter">
                            {completedTasks.length}
                          </span>
                        </button>
                        {completedExpanded && (
                          <div className="relay-list">
                            {completedTasks.map((t) => (
                              <button
                                key={t.id}
                                type="button"
                                className="relay-row"
                                onClick={() => setActiveTaskId(t.id)}
                              >
                                <Icon name="done" className="done" />
                                <span className="relay-grow">{t.title}</span>
                                <span className="relay-owner">
                                  <Icon name={renderOwnerIcon(t.owner)} />
                                  <span className="relay-ellipsis">
                                    {renderOwnerName(t.owner)}
                                  </span>
                                </span>
                                <span className="relay-state done">
                                  {TASK_STATUS_LABELS[t.status]}
                                </span>
                                <Icon name="next" />
                              </button>
                            ))}
                          </div>
                        )}
                      </section>
                    )}
                  </>
                )}

                {tab === "Team" && (
                  <div>
                    <p className="muted" style={{ marginBottom: 14 }}>
                      Select a role to edit its instructions and provider for
                      this project.
                    </p>

                    {unavailableProjectRoles.length > 0 && (
                      <div className="relay-notice warn">
                        <Icon name="question" />
                        <div>
                          <strong>Some role providers need setup</strong>
                          <p>
                            {unavailableProjectRoles
                              .map(
                                ({ role, guidance }) =>
                                  `${role.name} (${role.provider}): ${guidance.guidance}`,
                              )
                              .join(" ")}
                          </p>
                        </div>
                      </div>
                    )}

                    {projectRoles.length === 0 ? (
                      <p className="relay-empty">
                        No roles configured yet. Add a role to assign tasks.
                      </p>
                    ) : (
                      <div className="relay-list">
                        {projectRoles.map((r) => {
                          const g = getProviderGuidance(providers, r.provider);
                          const isCurrentLead = leadRole?.id === r.id;
                          return (
                            <div key={r.id} className="relay-row">
                              <button
                                type="button"
                                className="relay-flex relay-grow"
                                style={{
                                  background: "none",
                                  border: 0,
                                  padding: 0,
                                  textAlign: "left",
                                  cursor: "pointer",
                                  color: "inherit",
                                }}
                                onClick={() =>
                                  setRoleDialog({ open: true, role: r })
                                }
                              >
                                <span className="relay-badge">
                                  <Icon name={roleIcon(r.name)} />
                                </span>
                                <span className="relay-grow">
                                  {r.name}
                                  {isCurrentLead ? " · Lead" : ""}
                                  <small style={{ display: "block" }}>
                                    {r.instructions || "No instructions set"}
                                  </small>
                                </span>
                                <small>
                                  {r.provider}
                                  {!g.available ? " · setup needed" : ""}
                                </small>
                              </button>
                              {isCurrentLead ? (
                                <button
                                  type="button"
                                  className="relay-outline"
                                  disabled={busy}
                                  onClick={() =>
                                    void openPlanProposal(
                                      currentDraft.text.trim() ||
                                        `Build plan for ${currentProject.name}`,
                                    )
                                  }
                                >
                                  Push build plan
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="relay-outline"
                                  disabled={busy}
                                  onClick={() => void handleSetLeadRole(r.id)}
                                >
                                  Set as lead
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {tab === "Activity" && (
                  <div>
                    {projectActivity.length === 0 ? (
                      <p className="relay-empty">
                        Project updates will appear here.
                      </p>
                    ) : (
                      projectActivity.map((entry) => (
                        <div key={entry.id} className="relay-entry">
                          <small>{entry.actor}</small>
                          {entry.summary}
                        </div>
                      ))
                    )}
                  </div>
                )}

                {tab === "Terminals" && (
                  <div
                    className="relay-grow"
                    style={{ display: "flex", flexDirection: "column", minHeight: 0 }}
                    data-testid="terminal-mount-slot"
                  >
                    {TerminalsSlot ? (
                      <TerminalsSlot
                        client={client}
                        demoMode={demoMode}
                        projectId={currentProject.id}
                        pausedProjectIds={pausedProjectIds}
                      />
                    ) : renderTerminal ? (
                      renderTerminal({
                        project: currentProject,
                        roles: projectRoles,
                        tasks: projectTasks,
                      })
                    ) : terminalSlot ? (
                      terminalSlot
                    ) : (
                      <div className="relay-terminal-slot">
                        <Icon name="term" />
                        <strong>Terminal mount slot ready</strong>
                        <p className="muted">
                          Connect the terminal grid module to attach interactive
                          sessions for {currentProject.name}.
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {showComposer && currentProject && (
          <footer className="relay-foot">
            <div className="relay-wrap">
              {selectedRouteGuidance && (
                <div className="relay-notice warn" style={{ marginBottom: 10 }}>
                  <Icon name="question" />
                  <div>
                    <strong>
                      {selectedRouteGuidance.role.name} provider unavailable (
                      {selectedRouteGuidance.role.provider})
                    </strong>
                    <p>{selectedRouteGuidance.guidance.guidance}</p>
                  </div>
                </div>
              )}
              <div
                className={
                  composerDragOver
                    ? "relay-composer drag-over"
                    : "relay-composer"
                }
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "copy";
                  setComposerDragOver(true);
                }}
                onDragLeave={(e) => {
                  if (
                    !e.currentTarget.contains(e.relatedTarget as Node | null)
                  ) {
                    setComposerDragOver(false);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setComposerDragOver(false);
                  const dropped = extractDroppedText(e.dataTransfer);
                  if (!dropped.trim()) return;
                  setDrafts((prev) => {
                    const existing = getDraft(prev, currentProject.id).text;
                    return setDraft(prev, currentProject.id, {
                      text: appendDroppedText(existing, dropped),
                    });
                  });
                }}
              >
                <textarea
                  aria-label="Task or objective"
                  rows={2}
                  value={currentDraft.text}
                  placeholder={
                    currentDraft.route === "auto"
                      ? "Give your team an objective…"
                      : `Assign a task to ${renderOwnerName(currentDraft.route)}…`
                  }
                  onChange={(e) => {
                    const val = e.target.value;
                    setDrafts((prev) =>
                      setDraft(prev, currentProject.id, { text: val }),
                    );
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing
                    ) {
                      e.preventDefault();
                      void handleSubmitComposer();
                    }
                  }}
                />
                <div className="relay-flex">
                  <select
                    className="relay-route"
                    aria-label="Assign to"
                    value={currentDraft.route}
                    onChange={(e) => {
                      const route = e.target.value;
                      setDrafts((prev) =>
                        setDraft(prev, currentProject.id, { route }),
                      );
                    }}
                  >
                    <option value="auto">
                      Delegate to {leadRole?.name ?? "Project lead"}
                    </option>
                    {projectRoles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                    <option value={YOU_OWNER}>You</option>
                  </select>

                  <button
                    type="button"
                    className="relay-primary relay-send relay-push"
                    aria-label="Send"
                    disabled={busy || !currentDraft.text.trim()}
                    onClick={() => void handleSubmitComposer()}
                  >
                    <Icon name="send" />
                  </button>
                </div>
              </div>
            </div>
          </footer>
        )}
      </main>

      <TaskDrawer
        open={Boolean(activeTask)}
        task={activeTask}
        allTasks={projectTasks}
        roles={projectRoles}
        messages={snap?.messages ?? []}
        runs={snap?.runs ?? []}
        attempts={snap?.attempts ?? []}
        decisions={snap?.decisions ?? []}
        plans={projectPlans}
        leadRole={leadRole}
        providers={providers}
        client={client}
        busy={busy}
        onClose={() => setActiveTaskId(null)}
        onSelectTask={(id) => setActiveTaskId(id)}
        onChangeOwner={handleChangeTaskOwner}
        onTakeOver={handleTakeOverTask}
        onReturnToLead={handleReturnTaskToLead}
        onChangeStatus={handleChangeTaskStatus}
        onReview={handleReviewTask}
        onSendMessage={handleSendMessage}
        onResolveDecision={handleResolveDecision}
        onMutated={async () => {
          await refresh();
        }}
      />

      <RoleFormDialog
        open={roleDialog.open}
        role={roleDialog.role}
        isLead={Boolean(roleDialog.role && roleDialog.role.id === leadRole?.id)}
        providers={providers}
        busy={busy}
        onClose={() => setRoleDialog({ open: false, role: null })}
        onSubmit={handleSaveRole}
      />

      <Dialog
        open={newProjectOpen}
        title="New project"
        onClose={() => setNewProjectOpen(false)}
      >
        <form onSubmit={handleCreateProject}>
          <label>
            Project name
            <input
              required
              maxLength={60}
              value={newProjectName}
              onChange={(e) => setNewProjectName(e.target.value)}
              placeholder="Inventory App"
            />
          </label>
          <label>
            Folder path (optional)
            <input
              value={newProjectPath}
              onChange={(e) => setNewProjectPath(e.target.value)}
              placeholder="~/Projects/my-project"
            />
          </label>
          <div className="relay-actions">
            <button
              type="button"
              className="relay-outline relay-push"
              onClick={() => setNewProjectOpen(false)}
            >
              Cancel
            </button>
            <button type="submit" className="relay-primary" disabled={busy}>
              Create project
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={projectDetailsOpen}
        title="Project details"
        onClose={() => setProjectDetailsOpen(false)}
      >
        <form onSubmit={handleSaveProjectDetails}>
          <label>
            Project name
            <input
              required
              maxLength={60}
              value={detailsName}
              onChange={(e) => setDetailsName(e.target.value)}
            />
          </label>
          <label>
            Folder path or repository URL
            <input value={detailsWhere} readOnly />
          </label>
          <label>
            Where you left off
            <textarea
              rows={3}
              value={detailsNote}
              onChange={(e) => setDetailsNote(e.target.value)}
              placeholder="Next step or current blocker…"
            />
          </label>
          <div className="relay-actions">
            {currentProject && (
              <button
                type="button"
                className="relay-danger-outline"
                disabled={busy}
                onClick={() => {
                  setProjectDetailsOpen(false);
                  setDeleteProjectTarget(currentProject);
                }}
              >
                Delete project
              </button>
            )}
            <button
              type="button"
              className="relay-outline relay-push"
              onClick={() => setProjectDetailsOpen(false)}
            >
              Cancel
            </button>
            <button type="submit" className="relay-primary" disabled={busy}>
              Save details
            </button>
          </div>
        </form>
      </Dialog>

      <DeleteProjectDialog
        open={Boolean(deleteProjectTarget)}
        project={deleteProjectTarget}
        client={client}
        onClose={() => setDeleteProjectTarget(null)}
        onDeleted={async () => {
          const next = await refresh();
          if (next.projects.length === 0) {
            setNav("all");
          }
        }}
      />

      <Dialog
        open={newTaskOpen}
        title="New task"
        onClose={() => setNewTaskOpen(false)}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const title = newTaskTitle.trim();
            if (!title) return;
            setNewTaskTitle("");
            setNewTaskOpen(false);
            void createDirectTask(title, newTaskOwner);
          }}
        >
          <label>
            Task
            <textarea
              required
              rows={3}
              value={newTaskTitle}
              onChange={(e) => setNewTaskTitle(e.target.value)}
              placeholder="What needs to happen?"
            />
          </label>
          <label>
            Assign to
            <select
              value={newTaskOwner}
              onChange={(e) => setNewTaskOwner(e.target.value)}
            >
              {projectRoles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
              <option value={YOU_OWNER}>You</option>
            </select>
          </label>
          <div className="relay-actions">
            <button
              type="button"
              className="relay-outline relay-push"
              onClick={() => setNewTaskOpen(false)}
            >
              Cancel
            </button>
            <button type="submit" className="relay-primary" disabled={busy}>
              Create task
            </button>
          </div>
        </form>
      </Dialog>

      <PlanEditor
        open={planEditor.open}
        initialPlan={planEditor.plan}
        initialObjective={planEditor.objective}
        roles={projectRoles}
        leadRole={leadRole}
        activeRoleIds={activeRoleIds}
        busy={busy}
        onClose={() =>
          setPlanEditor({ open: false, plan: null, objective: "" })
        }
        onReject={handleRejectPlan}
        onRetry={handleRetryPlan}
        onSaveDraft={handleSavePlanDraft}
        onApprove={handleApproveEditedPlan}
      />

      <Dialog
        open={backupOpen}
        title="Backup & restore guidance"
        onClose={() => setBackupOpen(false)}
      >
        <p>
          Relay keeps its SQLite database, preferences, and artifacts in its
          application data directory and never stores raw terminal streams in
          backups.
        </p>
        <p>
          Before upgrading or migrating, pause scheduling, stop the service, and
          run the maintenance backup and restore commands from{" "}
          <code>scripts/maintenance</code> (for example, creating a consistent
          SQLite snapshot and artifact manifest, then verifying restore counts
          into a fresh profile with no live jobs).
        </p>
        <p className="muted">
          Back up your project repositories separately, including uncommitted
          working-tree edits.
        </p>
        <div className="relay-actions">
          <button
            type="button"
            className="relay-primary relay-push"
            onClick={() => setBackupOpen(false)}
          >
            Close guidance
          </button>
        </div>
      </Dialog>

      <FloatingToolbar
        usageOpen={usageOpen}
        onToggleUsage={toggleUsageMeter}
        onInsertSnippet={
          showComposer && currentProject
            ? (text) => {
                setDrafts((prev) => {
                  const existing = getDraft(prev, currentProject.id).text;
                  return setDraft(prev, currentProject.id, {
                    text: appendDroppedText(existing, text),
                  });
                });
              }
            : undefined
        }
      />
    </div>
  );
}
