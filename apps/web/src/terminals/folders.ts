import type { Snapshot } from "@relay/contracts";
import type { Project, Role } from "../workspace/state.ts";
import type { Session } from "./model.ts";

export interface ActiveFolderAgent {
  kind: "session" | "run";
  id: string;
  projectId: string;
  projectName: string;
  roleId: string;
  roleName: string;
  provider: string;
  state: string;
}

export interface OpenWorkingFolder {
  path: string;
  label: string;
  shortPath: string;
  projectId: string | null;
  projectName: string | null;
  agents: ActiveFolderAgent[];
  isActive: boolean;
}

const ACTIVE_STATES = new Set(["queued", "starting", "running", "waiting"]);

export function isSessionActive(session: Session | null | undefined): boolean {
  return Boolean(session && ACTIVE_STATES.has(session.state));
}

export function normalizeFolderPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

export function formatFolderShort(folderPath: string): string {
  const normalized = normalizeFolderPath(folderPath);
  if (!normalized) return "";
  const homeShort = normalized.replace(/^\/Users\/[^/]+/, "~");
  const parts = homeShort.split("/").filter(Boolean);
  if (parts.length <= 2) return homeShort;
  return `…/${parts.slice(-2).join("/")}`;
}

export function folderBaseName(folderPath: string): string {
  const normalized = normalizeFolderPath(folderPath);
  if (!normalized || normalized === "/") return normalized || "Folder";
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

export function parentFolderPath(folderPath: string): string {
  const normalized = normalizeFolderPath(folderPath);
  if (!normalized || normalized === "/" || normalized === "~") return normalized;
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return normalized.startsWith("/") ? "/" : normalized;
  return normalized.slice(0, idx);
}

export function resolveSessionFolder(
  session: Session | null | undefined,
  project: Project | undefined,
): string | null {
  const raw = session?.cwd ?? project?.source.canonicalFolder ?? null;
  return raw ? normalizeFolderPath(raw) : null;
}

function isPathInsideFolder(child: string, parent: string): boolean {
  const normChild = normalizeFolderPath(child);
  const normParent = normalizeFolderPath(parent);
  if (!normChild || !normParent) return false;
  return normChild === normParent || normChild.startsWith(`${normParent}/`);
}

function findMatchingProject(
  projects: Project[],
  folderPath: string,
): Project | undefined {
  const exact = projects.find(
    (p) =>
      p.source.canonicalFolder &&
      normalizeFolderPath(p.source.canonicalFolder) === folderPath,
  );
  if (exact) return exact;
  return projects.find(
    (p) =>
      p.source.canonicalFolder &&
      isPathInsideFolder(folderPath, p.source.canonicalFolder),
  );
}

/**
 * Builds an interactive inventory of open working folders across all active
 * terminal sessions, active managed runs, and tracked local project folders.
 * Active folders (with one or more working agents) are sorted first.
 */
export function buildOpenWorkingFolders(snap: Snapshot): OpenWorkingFolder[] {
  const byPath = new Map<string, OpenWorkingFolder>();
  const projectById = new Map<string, Project>(
    snap.projects.map((p) => [p.id, p]),
  );
  const roleById = new Map<string, Role>(snap.roles.map((r) => [r.id, r]));
  const workspaceById = new Map(snap.workspaces.map((w) => [w.id, w]));

  const ensureFolder = (rawPath: string, fallbackProject?: Project) => {
    const path = normalizeFolderPath(rawPath);
    if (!path) return null;
    let entry = byPath.get(path);
    if (!entry) {
      const matched =
        findMatchingProject(snap.projects, path) ?? fallbackProject;
      const isExactProject =
        matched?.source.canonicalFolder &&
        normalizeFolderPath(matched.source.canonicalFolder) === path;
      entry = {
        path,
        label: isExactProject && matched ? matched.name : folderBaseName(path),
        shortPath: formatFolderShort(path),
        projectId: matched?.id ?? null,
        projectName: matched?.name ?? null,
        agents: [],
        isActive: false,
      };
      byPath.set(path, entry);
    }
    return entry;
  };

  // Seed with all tracked local project folders
  for (const project of snap.projects) {
    if (project.source.canonicalFolder) {
      ensureFolder(project.source.canonicalFolder, project);
    }
  }

  // Add active interactive terminal sessions
  for (const session of snap.sessions) {
    if (!isSessionActive(session)) continue;
    const project = projectById.get(session.projectId);
    const role = roleById.get(session.roleId);
    const folder = resolveSessionFolder(session, project);
    if (!folder) continue;
    const entry = ensureFolder(folder, project);
    if (!entry) continue;
    entry.agents.push({
      kind: "session",
      id: session.id,
      projectId: session.projectId,
      projectName: project?.name ?? session.projectId,
      roleId: session.roleId,
      roleName: role?.name ?? session.roleId,
      provider: role?.provider ?? "interactive",
      state: session.state,
    });
    entry.isActive = true;
  }

  // Add active managed run attempts
  for (const attempt of snap.attempts) {
    if (!ACTIVE_STATES.has(attempt.state)) continue;
    const project = projectById.get(attempt.roleVersion.projectId);
    const ws = attempt.workspaceId
      ? workspaceById.get(attempt.workspaceId)
      : undefined;
    const folder = ws?.path ?? project?.source.canonicalFolder ?? null;
    if (!folder) continue;
    const entry = ensureFolder(folder, project);
    if (!entry) continue;
    entry.agents.push({
      kind: "run",
      id: attempt.id,
      projectId: attempt.roleVersion.projectId,
      projectName: project?.name ?? attempt.roleVersion.projectId,
      roleId: attempt.roleVersion.id,
      roleName: attempt.roleVersion.name,
      provider: attempt.roleVersion.provider,
      state: attempt.state,
    });
    entry.isActive = true;
  }

  return [...byPath.values()].sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    if (b.agents.length !== a.agents.length) {
      return b.agents.length - a.agents.length;
    }
    return a.label.localeCompare(b.label);
  });
}

/**
 * Returns all active agents currently working in a project or inside its
 * canonical folder (including sessions moved into a subfolder of that project).
 */
export function getProjectActiveAgents(
  snap: Snapshot | null,
  projectId: string,
): ActiveFolderAgent[] {
  if (!snap) return [];
  const project = snap.projects.find((p) => p.id === projectId);
  const projectFolder = project?.source.canonicalFolder
    ? normalizeFolderPath(project.source.canonicalFolder)
    : null;

  const folders = buildOpenWorkingFolders(snap);
  const seen = new Set<string>();
  const agents: ActiveFolderAgent[] = [];

  for (const folder of folders) {
    const folderMatchesProject =
      projectFolder !== null && isPathInsideFolder(folder.path, projectFolder);
    for (const agent of folder.agents) {
      const belongs = agent.projectId === projectId || folderMatchesProject;
      if (!belongs) continue;
      const key = `${agent.kind}:${agent.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      agents.push(agent);
    }
  }

  return agents;
}

/**
 * Hides working-folder badges belonging to paused projects until they are resumed.
 */
export function filterVisibleWorkingFolders(
  folders: OpenWorkingFolder[],
  pausedProjectIds?: readonly string[],
): OpenWorkingFolder[] {
  if (!pausedProjectIds || pausedProjectIds.length === 0) return folders;
  const paused = new Set(pausedProjectIds);
  return folders.filter((folder) => {
    if (folder.projectId && paused.has(folder.projectId)) return false;
    if (
      folder.projectId === null &&
      folder.agents.length > 0 &&
      folder.agents.every((a) => paused.has(a.projectId))
    ) {
      return false;
    }
    return true;
  });
}
