// Built-in preset bundles and the preset-name helpers built on them.
import { RULE_PRESETS } from "./schema.ts";
import type { CustomPresetMap } from "./custom-presets.ts";
import type { RulePreset } from "./schema.ts";
// Common settings for the descriptive-prompt rungs. Changing a rung is not
// permission escalation: each tool profile can only retain OMP's selection.
const PURE_FREEHAND = {
  profile: "bash",
  promptMode: "descriptive",
  skillMode: "catalog",
  mcpMode: "native",
  memoryMode: "lean",
  telemetry: "meter",
  cues: "on",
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
  contextReminderRepeat: 12,
} as const;
export const PRESETS = {
  native: {
    profile: "context",
    promptMode: "normal",
    skillMode: "native",
    mcpMode: "native",
    memoryMode: "native",
    autoTelemetry: false,
    telemetry: "ui",
    contextReminders: "adaptive",
    contextReminderRepeat: 32,
  },
  balanced: {
    profile: "context",
    promptMode: "minimal",
    skillMode: "compact",
    mcpMode: "native",
    memoryMode: "native",
    autoTelemetry: true,
    editTiming: "cache-aware",
    progressUpdates: "on",
    contextReminders: "adaptive",
    contextReminderRepeat: 16,
  },
  autonomous: {
    profile: "context",
    promptMode: "freehand",
    skillMode: "compact",
    mcpMode: "lazy",
    memoryMode: "native",
    autoTelemetry: false,
    telemetry: "adaptive",
    editTiming: "cache-aware",
    contextReminders: "periodic",
  },
  raw: {
    profile: "context",
    promptMode: "raw",
    skillMode: "compact",
    mcpMode: "lazy",
    memoryMode: "native",
    autoTelemetry: true,
    cues: "off",
    compaction: "last-resort",
    compactionMode: "last-resort",
    contextReminders: "adaptive",
    contextReminderRepeat: 24,
  },
  off: {
    profile: "off",
    promptMode: "normal",
    skillMode: "native",
    mcpMode: "native",
    memoryMode: "native",
    autoTelemetry: false,
  },
  unchained: {
    ...PURE_FREEHAND,
    cues: "off",
    skillMode: "off",
    transcriptScope: "full",
    autoPrune: "off",
    progressUpdates: "off",
    contextReminders: "off",
    contextReminderRepeat: 0,
  },
  freehand: PURE_FREEHAND,
  "freehand-core": {
    ...PURE_FREEHAND,
    profile: "hybrid",
    contextAccess: "both",
    skillMode: "compact",
    mcpMode: "lazy",
  },
  "freehand-omp": {
    ...PURE_FREEHAND,
    profile: "context",
    promptMode: "freehand",
    contextAccess: "both",
    skillMode: "compact",
    mcpMode: "lazy",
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
    skillMode: "compact",
    mcpMode: "lazy",
    memoryMode: "native",
    autoTelemetry: false,
    cues: "off",
    editTiming: "cache-aware",
    contextReminders: "adaptive",
    contextReminderRepeat: 16,
  },
  lite: {
    profile: "hybrid",
    promptMode: "minimal",
    skillMode: "off",
    mcpMode: "lazy",
    memoryMode: "lean",
    autoTelemetry: false,
    cues: "off",
    contextReminders: "periodic",
    contextReminderInterval: 8,
  },
  worker: {
    profile: "context",
    promptMode: "minimal",
    skillMode: "compact",
    mcpMode: "lazy",
    memoryMode: "lean",
    autoTelemetry: false,
    cues: "off",
  },
  guided: {
    profile: "context",
    promptMode: "normal",
    skillMode: "native",
    mcpMode: "native",
    memoryMode: "native",
    autoTelemetry: false,
    telemetry: "adaptive",
    editTiming: "cache-aware",
    progressUpdates: "on",
    contextReminders: "adaptive",
    contextReminderRepeat: 12,
  },
} as const;
export function presetBundle(name: unknown): Record<string, unknown> | null {
  if (typeof name !== "string") return null;
  if (Object.prototype.hasOwnProperty.call(PRESETS, name))
    return PRESETS[name as keyof typeof PRESETS] as Record<string, unknown>;
  return null;
}
export const isRulePreset = (v: string): v is RulePreset => (RULE_PRESETS as readonly string[]).includes(v);
export function knownPreset(value: string, custom?: CustomPresetMap): boolean {
  return isRulePreset(value) || !!custom?.has(value);
}
export function presetNames(custom?: CustomPresetMap): string[] {
  return [...RULE_PRESETS, ...[...(custom?.keys() ?? [])].filter((name) => !isRulePreset(name))];
}
