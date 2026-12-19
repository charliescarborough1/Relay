export { TerminalGrid, type TerminalGridProps } from "./TerminalGrid.tsx";
export { TerminalPane } from "./TerminalPane.tsx";
export {
  MoveFolderDialog,
  type MoveFolderDialogProps,
} from "./MoveFolderDialog.tsx";
export {
  OpenFoldersBar,
  type OpenFoldersBarProps,
} from "./OpenFoldersBar.tsx";
export {
  buildOpenWorkingFolders,
  filterVisibleWorkingFolders,
  folderBaseName,
  formatFolderShort,
  getProjectActiveAgents,
  isSessionActive,
  normalizeFolderPath,
  parentFolderPath,
  resolveSessionFolder,
  type ActiveFolderAgent,
  type OpenWorkingFolder,
} from "./folders.ts";
export {
  XtermView,
  createDomTerminalEngine,
  createXtermEngine,
  type TerminalDimensions,
  type TerminalEngine,
  type TerminalEngineFactory,
} from "./XtermView.tsx";
export {
  MOBILE_BREAKPOINT_PX,
  buildLayoutSavePayload,
  buildProjectRoleGroups,
  defaultProjectLayout,
  effectivePaneCount,
  encodeTargetId,
  findCurrentTaskForRole,
  findSessionForPane,
  inferPaneKind,
  isMobileViewport,
  isMultiLinePaste,
  isSessionMissingOrStopped,
  parseTargetId,
  resolveProfileIdForRole,
  swapPaneTarget,
  type PaneCount,
  type PaneKind,
  type PaneSlot,
  type ProjectTerminalLayout,
  type SavedLayout,
  type Session,
} from "./model.ts";
export {
  createTerminalsFixtureClient,
  createTerminalsFixtureSeed,
} from "./fixtureHarness.ts";
