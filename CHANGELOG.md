# Changelog

All notable changes to Relay are documented in this file.

## [Unreleased] - 2026-12-16

### Added
- **Usage Meter & Context Usage Counter (split by active providers)**
  - Added per-provider token usage, cost, active run/session counts, and context-window utilization meters (`apps/web/src/workspace/usage.ts`, `apps/web/src/workspace/UsageMeterPanel.tsx`).
  - Added one-click toggle pill in the top workspace bar, `Alt+U` keyboard shortcut, and a **Usage** quick-toggle in the floating Tools bar, with `localStorage` persistence and a **Project / All projects** scope switch.
  - Added color-coded context thresholds (normal, warning `>=70%`, critical `>=90%`) and model-aware context limits (e.g., 200k for Claude/Codex, 16.4k for Ollama, 1M for Gemini).
- **Floating Toolbar & Drag-and-Drop Text Bucket**
  - Added persistent bottom-right **Tools** dock with a **Bucket** for saving highlighted, dragged, clipboard, or pasted snippets (`apps/web/src/workspace/FloatingToolbar.tsx`, `apps/web/src/workspace/bucket.ts`).
  - Enabled dragging saved snippets directly into the workspace prompt composer and interactive terminal prompt boxes (`apps/web/src/workspace/Workspace.tsx`, `apps/web/src/terminals/TerminalPane.tsx`).
- **Sidebar Project Reordering & Pause Controls**
  - Added drag-and-drop project reordering in the sidebar with persisted ordering (`apps/web/src/workspace/state.ts`, `apps/web/src/workspace/Workspace.tsx`).
  - Added per-project pause/resume toggles to hide active working-folder badges over terminals (`apps/web/src/terminals/folders.ts`, `apps/web/src/terminals/TerminalGrid.tsx`).
- **Relay CLI, Background Daemon & MCP Server**
  - Added `relay` CLI (`start`, `daemon`, `mcp`, `status`) and runtime discovery (`apps/server/src/bootstrap/cli.ts`, `apps/server/src/bootstrap/runtime.ts`, `package.json`).
  - Added MCP server support over loopback HTTP and stdio bridge (`apps/server/src/mcp/`) with optional `--mcp-allow-approvals` gating so approvals stay human-only by default.

### Tests
- Added unit tests for usage & context aggregation/rendering, bucket helpers, project ordering/pause toggles (`apps/web/src/workspace/workspace.test.tsx`), terminal folder filtering (`apps/web/src/terminals/terminals.test.tsx`), and MCP server/bridge behavior (`apps/server/src/mcp/mcp.test.ts`).

---

## Earlier work
- Working-folder switching and active-agent folder indicators
- Project deletion and maximized terminal grid layout
- Lead plan generation, delegation advisor, and plan review flow
- Fix for infinite downward terminal expansion on session start
- Interactive Antigravity (`agy`) and Ollama terminal profiles for the 4-pane grid
