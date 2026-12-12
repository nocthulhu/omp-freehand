// Plugin identity, the settings schema, and the preference types derived from it.
import { schemaDescription } from "../setting-docs.ts";
export const PLUGIN_NAME = "omp-freehand";
export const VERSION = "0.40.1";
// Presets a session can resolve to. stock means Freehand stays out of that
// session entirely (stock OMP prompt, tools, and settings).
// Stable command IDs, in order from fewer harness instructions to full OMP.
export const ACTIVE_PRESET_BASES = [
  "unchained",
  "freehand",
  "freehand-core",
  "freehand-omp",
  "raw",
  "autonomous",
  "headless",
  "lite",
  "worker",
  "balanced",
  "guided",
  "native",
] as const;
export type PresetBase = (typeof ACTIVE_PRESET_BASES)[number];
export const PRESET_SPECTRUM = [...ACTIVE_PRESET_BASES, "stock"] as const;
export const RULE_PRESETS = [...PRESET_SPECTRUM, "off"] as const;
export type RulePreset = (typeof RULE_PRESETS)[number];
// Preset names saved by older configurations, migrated when read. Routing and
// session references keep the legacy name until resolution, where the migrated
// base and overrides are applied; settings that store a full definition (the
// global preset's sibling fields, custom presets, model/role configs) carry
// the overrides explicitly.
export const LEGACY_PRESET_MIGRATIONS = {
  hybrid: { base: "freehand-core", overrides: { memoryMode: "native" } },
  economy: { base: "freehand-omp", overrides: {} },
} as const;
type LegacyPreset = keyof typeof LEGACY_PRESET_MIGRATIONS;
export const isLegacyPreset = (v: string): v is LegacyPreset =>
  Object.prototype.hasOwnProperty.call(LEGACY_PRESET_MIGRATIONS, v);
export function migratedPresetName(name: string): string {
  return isLegacyPreset(name) ? LEGACY_PRESET_MIGRATIONS[name].base : name;
}
export const SETTINGS_SCHEMA = {
  preset: {
    type: "enum",
    values: ["inherit", ...RULE_PRESETS],
    default: "inherit",
    description: schemaDescription("preset"),
  },
  promptMode: {
    type: "enum",
    values: ["inherit", "normal", "minimal", "freehand", "descriptive", "raw"],
    default: "inherit",
    description: schemaDescription("promptMode"),
  },
  promptProjectContext: { type: "boolean", default: true, description: schemaDescription("promptProjectContext") },
  targetConfigs: { type: "string", default: "", description: schemaDescription("targetConfigs") },
  customPresets: { type: "string", default: "", description: schemaDescription("customPresets") },
  toolProfile: {
    type: "enum",
    values: ["inherit", "native", "hybrid", "bash", "off"],
    default: "inherit",
    description: schemaDescription("toolProfile"),
  },
  agents: { type: "string", default: "main", description: schemaDescription("agents") },
  models: { type: "string", default: "", description: schemaDescription("models") },
  skillMode: {
    type: "enum",
    values: ["inherit", "catalog", "full", "off"],
    default: "inherit",
    description: schemaDescription("skillMode"),
  },
  memoryMode: {
    type: "enum",
    values: ["inherit", "native", "lean"],
    default: "inherit",
    description: schemaDescription("memoryMode"),
  },
  cues: { type: "enum", values: ["inherit", "on", "off"], default: "inherit", description: schemaDescription("cues") },
  reminders: {
    type: "enum",
    values: ["inherit", "native", "off"],
    default: "inherit",
    description: schemaDescription("reminders"),
  },
  progressUpdates: {
    type: "enum",
    values: ["inherit", "on", "off"],
    default: "inherit",
    description: schemaDescription("progressUpdates"),
  },
  progressSilentTurns: {
    type: "number",
    min: 1,
    max: 128,
    step: 1,
    default: 5,
    description: schemaDescription("progressSilentTurns"),
  },
  progressSilentSeconds: {
    type: "number",
    min: 1,
    max: 600,
    step: 1,
    default: 60,
    description: schemaDescription("progressSilentSeconds"),
  },
  progressMaxReminders: {
    type: "number",
    min: 1,
    max: 10,
    step: 1,
    default: 3,
    description: schemaDescription("progressMaxReminders"),
  },
  contextReminders: {
    type: "enum",
    values: ["inherit", "off", "adaptive", "periodic"],
    default: "inherit",
    description: schemaDescription("contextReminders"),
  },
  contextReminderInterval: {
    type: "number",
    min: 1,
    max: 128,
    step: 1,
    default: 16,
    description: schemaDescription("contextReminderInterval"),
  },
  ttsr: {
    type: "enum",
    values: ["inherit", "native", "off"],
    default: "inherit",
    description: schemaDescription("ttsr"),
  },
  intentTracing: {
    type: "enum",
    values: ["inherit", "native", "off"],
    default: "inherit",
    description: schemaDescription("intentTracing"),
  },
  bashOutput: {
    type: "enum",
    values: ["inherit", "native", "raw"],
    default: "inherit",
    description: schemaDescription("bashOutput"),
  },
  autoPrune: {
    type: "enum",
    values: ["inherit", "native", "off"],
    default: "inherit",
    description: schemaDescription("autoPrune"),
  },
  telemetry: {
    type: "enum",
    values: ["inherit", "manual", "auto", "adaptive", "ui", "meter"],
    default: "inherit",
    description: schemaDescription("telemetry"),
  },
  meterStyle: {
    type: "enum",
    values: ["inherit", "freehand", "percent"],
    default: "inherit",
    description: schemaDescription("meterStyle"),
  },
  editTiming: {
    type: "enum",
    values: ["inherit", "immediate", "cache-aware"],
    default: "inherit",
    description: schemaDescription("editTiming"),
  },
  telemetryInterval: {
    type: "number",
    min: 1,
    max: 128,
    step: 1,
    default: 8,
    description: schemaDescription("telemetryInterval"),
  },
  contextAccess: {
    type: "enum",
    values: ["inherit", "tool", "file", "both"],
    default: "inherit",
    description: schemaDescription("contextAccess"),
  },
  transcriptScope: {
    type: "enum",
    values: ["inherit", "safe", "full"],
    default: "inherit",
    description: schemaDescription("transcriptScope"),
  },
  contextEditing: {
    type: "enum",
    values: ["inherit", "enabled", "paused"],
    default: "inherit",
    description: schemaDescription("contextEditing"),
  },
  discovery: {
    type: "enum",
    values: ["inherit", "essential", "discoverable"],
    default: "inherit",
    description: schemaDescription("discovery"),
  },
  compaction: {
    type: "enum",
    values: ["inherit", "native", "last-resort", "freehand"],
    default: "inherit",
    description: schemaDescription("compaction"),
  },
  compactionReserve: {
    type: "number",
    min: 50,
    max: 99,
    step: 1,
    default: 95,
    description: schemaDescription("compactionReserve"),
  },
  statusIndicator: { type: "boolean", default: true, description: schemaDescription("statusIndicator") },
  quietStartup: { type: "boolean", default: true, description: schemaDescription("quietStartup") },
  promptCache: { type: "boolean", default: true, description: schemaDescription("promptCache") },
  pressureThreshold: {
    type: "number",
    min: 0,
    max: 95,
    step: 5,
    default: 60,
    description: schemaDescription("pressureThreshold"),
  },
} as const;
export type NativePreferences = Partial<{ -readonly [K in keyof typeof SETTINGS_SCHEMA]: string | number | boolean }>;
export type NativeSettingKey = keyof typeof SETTINGS_SCHEMA;
export type NativeSettingValue = string | number | boolean;
export type NativeSettingWriter = (
  name: string,
  cwd: string,
  key: NativeSettingKey,
  value: NativeSettingValue,
) => Promise<void>;
export type SettingsSnapshot = {
  status: "native" | "unavailable" | "invalid" | "standalone";
  preferences: NativePreferences;
  ignored: string[];
  reason?: string;
  transport?: "native-api" | "native-cli" | "injected";
};
export type NativeSettingField = (typeof SETTINGS_SCHEMA)[NativeSettingKey];
export const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
