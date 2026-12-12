// Built-in preset bundles and the preset-name helpers built on them.
import { LEGACY_PRESET_MIGRATIONS, RULE_PRESETS, isLegacyPreset } from "./schema.ts";
import type { CustomPresetMap } from "./custom-presets.ts";
import type { RulePreset } from "./schema.ts";
// Common settings for the descriptive-prompt rungs. Changing a rung is not
// permission escalation: each tool profile can only retain OMP's selection.
const PURE_FREEHAND = {
  profile: "bash",
  promptMode: "descriptive",
  skillMode: "catalog",
  memoryMode: "lean",
  telemetry: "meter",
  cues: "off",
  contextAccess: "file",
  compaction: "freehand",
  compactionMode: "freehand",
  reminders: "off",
  ttsr: "off",
  intentTracing: "off",
  bashOutput: "raw",
  meterStyle: "freehand",
  progressUpdates: "on",
  contextReminders: "adaptive",
} as const;
export const PRESETS = {
  native: {
    profile: "context",
    promptMode: "normal",
    skillMode: "full",
    memoryMode: "native",
    autoTelemetry: false,
    telemetry: "ui",
    contextReminders: "adaptive",
  },
  balanced: {
    profile: "context",
    promptMode: "minimal",
    skillMode: "catalog",
    memoryMode: "native",
    autoTelemetry: true,
    editTiming: "cache-aware",
    progressUpdates: "on",
    contextReminders: "adaptive",
  },
  autonomous: {
    profile: "context",
    promptMode: "freehand",
    skillMode: "catalog",
    memoryMode: "native",
    autoTelemetry: false,
    telemetry: "adaptive",
    editTiming: "cache-aware",
    contextReminders: "periodic",
  },
  raw: {
    profile: "context",
    promptMode: "raw",
    skillMode: "catalog",
    memoryMode: "native",
    autoTelemetry: true,
    cues: "off",
    compaction: "last-resort",
    compactionMode: "last-resort",
    contextReminders: "adaptive",
  },
  off: { profile: "off", promptMode: "normal", skillMode: "full", memoryMode: "native", autoTelemetry: false },
  unchained: {
    ...PURE_FREEHAND,
    skillMode: "off",
    transcriptScope: "full",
    autoPrune: "off",
    progressUpdates: "off",
    contextReminders: "off",
  },
  freehand: PURE_FREEHAND,
  "freehand-core": { ...PURE_FREEHAND, profile: "hybrid", contextAccess: "both" },
  "freehand-omp": {
    ...PURE_FREEHAND,
    profile: "context",
    contextAccess: "both",
    memoryMode: "native",
    compaction: "native",
    compactionMode: "native",
    reminders: "native",
    ttsr: "native",
    intentTracing: "native",
    bashOutput: "native",
    editTiming: "cache-aware",
  },
  headless: {
    profile: "context",
    promptMode: "freehand",
    skillMode: "catalog",
    memoryMode: "native",
    autoTelemetry: false,
    cues: "off",
    editTiming: "cache-aware",
    contextReminders: "adaptive",
  },
  lite: {
    profile: "hybrid",
    promptMode: "minimal",
    skillMode: "off",
    memoryMode: "lean",
    autoTelemetry: false,
    cues: "off",
    contextReminders: "periodic",
    contextReminderInterval: 8,
  },
  worker: {
    profile: "context",
    promptMode: "minimal",
    skillMode: "catalog",
    memoryMode: "lean",
    autoTelemetry: false,
    cues: "off",
  },
  guided: {
    profile: "context",
    promptMode: "normal",
    skillMode: "full",
    memoryMode: "native",
    autoTelemetry: false,
    telemetry: "adaptive",
    progressUpdates: "on",
    contextReminders: "adaptive",
  },
} as const;
export function presetBundle(name: unknown): Record<string, unknown> | null {
  if (typeof name !== "string") return null;
  if (Object.prototype.hasOwnProperty.call(PRESETS, name))
    return PRESETS[name as keyof typeof PRESETS] as Record<string, unknown>;
  if (isLegacyPreset(name)) {
    const migration = LEGACY_PRESET_MIGRATIONS[name];
    return { ...PRESETS[migration.base], ...migration.overrides };
  }
  return null;
}
export const isRulePreset = (v: string): v is RulePreset => (RULE_PRESETS as readonly string[]).includes(v);
export function knownPreset(value: string, custom?: CustomPresetMap): boolean {
  return isRulePreset(value) || isLegacyPreset(value) || !!custom?.has(value);
}
export function presetNames(custom?: CustomPresetMap): string[] {
  return [...RULE_PRESETS, ...[...(custom?.keys() ?? [])].filter((name) => !isRulePreset(name))];
}
