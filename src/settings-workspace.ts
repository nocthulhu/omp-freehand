// Public surface for the settings workspace opened from /freehand commands.
// Implementation lives in ./settings/workspace*.ts.
export type { WorkspaceAction, WorkspaceActionOptions, WorkspaceTab } from "./settings/workspace-types.ts";
export { createSettingsWorkspaceComponent, openSettingsWorkspace } from "./settings/workspace.ts";
