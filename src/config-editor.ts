// Public surface for the exact-config editor. Implementation lives in
// ./settings/config-editor*.ts; terminal input helpers are re-exported from
// ./terminal-input.ts for existing callers.
export {
  clipConfigText,
  configSectionStrip,
  createTerminalInputParser,
  padConfigText,
  tokenizeTerminalInput,
  visibleTextWidth,
  wrapConfigLines,
  wrapConfigText,
} from "./terminal-input.ts";
export { configOverlayOptions, followListCursor, settingsViewport } from "./settings/config-editor-helpers.ts";
export { createConfigEditorComponent, openConfigEditor } from "./settings/config-editor.ts";
export type {
  ConfigEditorComponent,
  ConfigEditorField,
  ConfigEditorHost,
  ConfigEditorOptions,
  ConfigEditorPreset,
  ConfigEditorResult,
  ConfigEditorTheme,
} from "./settings/config-editor-types.ts";
export type { ConfigEditorContext } from "./settings/config-editor.ts";
