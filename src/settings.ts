// Native plugin configuration. OMP owns reading/merging/writing its settings.
// This adapter only consumes allowlisted preference fields. Neither project settings
// nor a preset can create an effort grant, an assistant grant, or a dynamic tool grant.
// Implementation lives in ./settings/; this file is the public surface other
// modules, tests, and scripts import.
export {
  ACTIVE_PRESET_BASES,
  PLUGIN_NAME,
  PRESET_SPECTRUM,
  RULE_PRESETS,
  SETTINGS_SCHEMA,
  VERSION,
} from "./settings/schema.ts";
export { PRESETS } from "./settings/presets.ts";
export {
  DEFAULT_UI,
  SETTING_PARAMETERS,
  effectiveSettingValue,
  effectiveUi,
  inactiveSettings,
  loadMode,
  resolvePreferences,
  presetBaseValue,
  resolveModeSettings,
  resolveReminderSettings,
} from "./settings/resolve.ts";
export {
  PRESET_OVERRIDE_KEYS,
  agentsWithMainPreset,
  customPresetNameError,
  customPresetsFromPreferences,
  formatCustomPresets,
  parseCustomPresets,
  presetReferences,
  removedCustomPresetNames,
  renamedPresetReferences,
  targetDefaultDraft,
} from "./settings/custom-presets.ts";
export { agentInScope, formatAgentScope, parseAgentScope } from "./settings/agent-scope.ts";
export { matchModelRule, parseModelRules } from "./settings/model-rules.ts";
export {
  configForTarget,
  configuredTargetIds,
  describeTargetPreset,
  exactConfigTarget,
  getTargetConfig,
  targetShadowingNotes,
  validConfigTarget,
  withTargetConfig,
} from "./settings/targets.ts";
export {
  activeSessionPresetPins,
  agentScopeWithLiveOverride,
  classifyModelInventory,
  forcedSessionPreset,
  modelRulesWithLiveOverride,
  resolvedPresetPreferences,
  routingWarnings,
  sessionPreset,
  guardedSettingKeys,
  settingsConflictKeys,
  sharedRoleWarnings,
  staleLiveRuleReferences,
} from "./settings/routing.ts";
export {
  nativeOmpCommand,
  nativeTextError,
  readNativeSettings,
  validateNativePreferences,
  writeNativeSetting,
} from "./settings/native-io.ts";
export type {
  NativePreferences,
  NativeSettingKey,
  NativeSettingValue,
  NativeSettingWriter,
  PresetPreferences,
  RulePreset,
  SettingsSnapshot,
} from "./settings/schema.ts";
export type {
  AutoPruneMode,
  BashOutputMode,
  CompactionMode,
  ContextAccess,
  CueMode,
  EditTiming,
  IntentTracingMode,
  MediaEditsMode,
  MeterStyle,
  RemindersMode,
  ResolvedModeSettings,
  ResolvedReminderSettings,
  TranscriptScope,
  TtsrMode,
  UiPreferences,
} from "./settings/resolve.ts";
export type { CustomPresetDefinition, CustomPresetMap } from "./settings/custom-presets.ts";
export type { AgentScope } from "./settings/agent-scope.ts";
export type { ModelRule } from "./settings/model-rules.ts";
export type { ConfigTarget, TargetConfig } from "./settings/targets.ts";
export type { PresetTarget, RoutingInventory } from "./settings/routing.ts";
export type { PluginSettingsApi } from "./settings/native-io.ts";
export type { McpMode } from "./mcp-lazy.ts";
