// Resolving saved preferences into the mode, reminder, and UI settings the runtime uses.
import { SETTINGS_SCHEMA } from "./schema.ts";
import type { NativePreferences, NativeSettingKey, NativeSettingValue, RulePreset } from "./schema.ts";
import { presetBundle } from "./presets.ts";
export type CueMode = "on" | "off";
export type ContextAccess = "tool" | "file" | "both";
export type TranscriptScope = "safe" | "full";
export type CompactionMode = "native" | "last-resort" | "freehand";
export type RemindersMode = "native" | "off";
export type TtsrMode = "native" | "off";
export type IntentTracingMode = "native" | "off";
export type BashOutputMode = "native" | "raw";
export type AutoPruneMode = "native" | "off";
export type ProgressUpdatesMode = "on" | "off";
export type ContextRemindersMode = "off" | "adaptive" | "periodic";
export type ResolvedReminderSettings = {
  progressUpdates: ProgressUpdatesMode;
  progressSilentTurns: number;
  progressSilentSeconds: number;
  progressMaxReminders: number;
  contextReminders: ContextRemindersMode;
  contextReminderInterval: number;
};
export type MeterStyle = "freehand" | "percent";
export type EditTiming = "immediate" | "cache-aware";
export type ResolvedModeSettings = {
  cues: CueMode;
  meter: boolean;
  meterStyle: MeterStyle;
  editTiming: EditTiming;
  contextAccess: ContextAccess;
  transcriptScope: TranscriptScope;
  compactionMode: CompactionMode;
  compactionReserve: number;
  promptProjectContext: boolean;
  reminders: RemindersMode;
  ttsr: TtsrMode;
  intentTracing: IntentTracingMode;
  bashOutput: BashOutputMode;
  autoPrune: AutoPruneMode;
};
// Structural base for per-model/profile defaults. Missing or "inherit" native
export type ModeSettingsBase = Partial<ResolvedModeSettings> & {
  telemetry?: string;
  compaction?: "native" | "last-resort" | "freehand";
};
export function resolveModeSettings(p: NativePreferences, base?: ModeSettingsBase | null): ResolvedModeSettings {
  const preset = presetBundle(p.preset);
  const b: ModeSettingsBase = { ...(base ?? {}), ...(preset ?? {}) };
  const cues: CueMode =
    p.cues === "on" || p.cues === "off" ? p.cues : b.cues === "on" || b.cues === "off" ? b.cues : "on";
  const telemetry = typeof p.telemetry === "string" && p.telemetry !== "inherit" ? p.telemetry : null;
  const meter =
    telemetry !== null
      ? telemetry === "meter"
      : typeof b.meter === "boolean"
        ? b.meter
        : typeof b.telemetry === "string" && b.telemetry !== "inherit"
          ? b.telemetry === "meter"
          : false;
  const contextAccess: ContextAccess =
    p.contextAccess === "tool" || p.contextAccess === "file" || p.contextAccess === "both"
      ? p.contextAccess
      : b.contextAccess === "tool" || b.contextAccess === "file" || b.contextAccess === "both"
        ? b.contextAccess
        : "tool";
  const compactionAllowed = (v: unknown): v is CompactionMode =>
    v === "native" || v === "last-resort" || v === "freehand";
  const compactionMode: CompactionMode = compactionAllowed(p.compaction)
    ? p.compaction
    : compactionAllowed(b.compactionMode)
      ? b.compactionMode
      : compactionAllowed(b.compaction)
        ? b.compaction
        : "native";
  const transcriptScope: TranscriptScope =
    p.transcriptScope === "safe" || p.transcriptScope === "full"
      ? p.transcriptScope
      : b.transcriptScope === "safe" || b.transcriptScope === "full"
        ? b.transcriptScope
        : "safe";
  const reserve = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 50 && v <= 99;
  const compactionReserve = reserve(p.compactionReserve)
    ? p.compactionReserve
    : reserve(b.compactionReserve)
      ? b.compactionReserve
      : 95;
  const promptProjectContext =
    typeof p.promptProjectContext === "boolean"
      ? p.promptProjectContext
      : typeof b.promptProjectContext === "boolean"
        ? b.promptProjectContext
        : true;
  const reminders: RemindersMode =
    p.reminders === "off" ? "off" : p.reminders === "native" ? "native" : b.reminders === "off" ? "off" : "native";
  const ttsr: TtsrMode =
    p.ttsr === "off" ? "off" : p.ttsr === "native" ? "native" : b.ttsr === "off" ? "off" : "native";
  const intentTracing: IntentTracingMode =
    p.intentTracing === "off"
      ? "off"
      : p.intentTracing === "native"
        ? "native"
        : b.intentTracing === "off"
          ? "off"
          : "native";
  const bashOutput: BashOutputMode =
    p.bashOutput === "raw" ? "raw" : p.bashOutput === "native" ? "native" : b.bashOutput === "raw" ? "raw" : "native";
  const autoPrune: AutoPruneMode =
    p.autoPrune === "off" ? "off" : p.autoPrune === "native" ? "native" : b.autoPrune === "off" ? "off" : "native";
  const meterStyle: MeterStyle =
    p.meterStyle === "freehand"
      ? "freehand"
      : p.meterStyle === "percent"
        ? "percent"
        : b.meterStyle === "freehand"
          ? "freehand"
          : "percent";
  const editTiming: EditTiming =
    p.editTiming === "cache-aware"
      ? "cache-aware"
      : p.editTiming === "immediate"
        ? "immediate"
        : b.editTiming === "cache-aware"
          ? "cache-aware"
          : "immediate";
  return {
    cues,
    meter,
    meterStyle,
    editTiming,
    contextAccess,
    transcriptScope,
    compactionMode,
    compactionReserve,
    promptProjectContext,
    reminders,
    ttsr,
    intentTracing,
    bashOutput,
    autoPrune,
  };
}
// Freehand's own progress/context reminders, resolved separately from mode
// settings and from OMP's native Todo reminders. Callers pass preferences
// already resolved by resolvedPresetPreferences, so custom presets arrive
// expanded as their base preset plus explicit overrides. Explicit valid
// values win, then the built-in preset bundle, then Off (enums) or the
// schema default (numbers, bounded by the schema). Full OMP (stock) and
// Off presets stay silent even when a value is saved.
export function resolveReminderSettings(p: NativePreferences): ResolvedReminderSettings {
  const preset = presetBundle(p.preset) as Partial<ResolvedReminderSettings> | null;
  const silent = p.preset === "stock" || p.preset === "off";
  const progressUpdates: ProgressUpdatesMode =
    silent || p.progressUpdates === "off" || (p.progressUpdates !== "on" && preset?.progressUpdates !== "on")
      ? "off"
      : "on";
  const contextReminders: ContextRemindersMode = silent
    ? "off"
    : p.contextReminders === "adaptive" || p.contextReminders === "periodic" || p.contextReminders === "off"
      ? p.contextReminders
      : preset?.contextReminders === "adaptive" ||
          preset?.contextReminders === "periodic" ||
          preset?.contextReminders === "off"
        ? preset.contextReminders
        : "off";
  const numberValue = (
    key: "progressSilentTurns" | "progressSilentSeconds" | "progressMaxReminders" | "contextReminderInterval",
  ): number => {
    const field = SETTINGS_SCHEMA[key];
    const valid = (v: unknown): v is number =>
      typeof v === "number" && Number.isInteger(v) && v >= field.min && v <= field.max;
    return valid(p[key]) ? p[key] : valid(preset?.[key]) ? (preset[key] as number) : field.default;
  };
  return {
    progressUpdates,
    progressSilentTurns: numberValue("progressSilentTurns"),
    progressSilentSeconds: numberValue("progressSilentSeconds"),
    progressMaxReminders: numberValue("progressMaxReminders"),
    contextReminders,
    contextReminderInterval: numberValue("contextReminderInterval"),
  };
}
export const DEFAULT_UI = {
  telemetryInterval: 8,
  statusIndicator: true,
  quietStartup: true,
  promptCache: true,
  uiTelemetry: false,
  adaptiveTelemetry: false,
  pressureThreshold: 60,
  cues: "on" as CueMode,
  meter: false,
  meterStyle: "percent" as MeterStyle,
  editTiming: "immediate" as EditTiming,
  contextAccess: "tool" as ContextAccess,
  transcriptScope: "safe" as TranscriptScope,
  compactionMode: "native" as CompactionMode,
  compactionReserve: 95,
  promptProjectContext: true,
  reminders: "native" as RemindersMode,
  ttsr: "native" as TtsrMode,
  intentTracing: "native" as IntentTracingMode,
  bashOutput: "native" as BashOutputMode,
  autoPrune: "native" as AutoPruneMode,
} as const;
/** The value a set of saved preferences runs with for one setting, using the session's own resolvers. */
export function effectiveSettingValue(prefs: NativePreferences, key: NativeSettingKey): NativeSettingValue {
  if (
    key === "progressUpdates" ||
    key === "progressSilentTurns" ||
    key === "progressSilentSeconds" ||
    key === "progressMaxReminders" ||
    key === "contextReminders" ||
    key === "contextReminderInterval"
  )
    return resolveReminderSettings(prefs)[key];
  const explicit = prefs[key];
  if (explicit !== undefined && explicit !== "inherit" && !(key === "preset")) return explicit;
  const merged = mergePreferences(null, false, prefs) ?? {
    profile: "context",
    promptMode: "normal",
    skillMode: "full",
    memoryMode: "native",
    autoTelemetry: false,
  };
  const mode = resolveModeSettings(prefs);
  const ui = effectiveUi(prefs);
  switch (key) {
    case "toolProfile":
      return merged.profile === "context" ? "native" : merged.profile;
    case "promptMode":
      return merged.promptMode;
    case "skillMode":
      return merged.skillMode;
    case "memoryMode":
      return merged.memoryMode;
    case "telemetry":
      return mode.meter
        ? "meter"
        : ui.uiTelemetry
          ? "ui"
          : merged.autoTelemetry
            ? "auto"
            : ui.adaptiveTelemetry
              ? "adaptive"
              : "manual";
    case "compaction":
      return mode.compactionMode;
    case "cues":
    case "contextAccess":
    case "transcriptScope":
    case "compactionReserve":
    case "promptProjectContext":
    case "reminders":
    case "ttsr":
    case "intentTracing":
    case "bashOutput":
    case "autoPrune":
    case "meterStyle":
    case "editTiming":
      return mode[key];
    case "telemetryInterval":
      return mode.meter ? 1 : ui.telemetryInterval;
    case "statusIndicator":
    case "quietStartup":
    case "promptCache":
    case "pressureThreshold":
      return ui[key];
    case "contextEditing":
      return "enabled";
    case "discovery":
      return loadMode(prefs, "");
    default:
      return explicit ?? SETTINGS_SCHEMA[key].default;
  }
}
/** The value a built-in base runs with for one setting. */
export function presetBaseValue(base: RulePreset, key: NativeSettingKey): NativeSettingValue {
  return effectiveSettingValue({ preset: base }, key);
}
// Settings that are a parameter of another choice: they do something only while that
// choice is in effect. Every other setting acts on its own in every combination.
export const SETTING_PARAMETERS: Partial<
  Record<NativeSettingKey, { owner: NativeSettingKey; when: (prefs: NativePreferences) => boolean; needs: string }>
> = {
  telemetryInterval: {
    owner: "telemetry",
    when: (p) => ["auto", "ui", "meter"].includes(String(effectiveSettingValue(p, "telemetry"))),
    needs: "Telemetry is Auto, UI only, or Meter",
  },
  compactionReserve: {
    owner: "compaction",
    when: (p) => effectiveSettingValue(p, "compaction") === "last-resort",
    needs: "Compaction is Last resort (FreeHand uses it only when the model's window is unknown)",
  },
  transcriptScope: {
    owner: "contextAccess",
    when: (p) => effectiveSettingValue(p, "contextAccess") !== "tool",
    needs: "Context access is Transcript file or Both",
  },
  discovery: {
    owner: "contextAccess",
    when: (p) => effectiveSettingValue(p, "contextAccess") !== "file",
    needs: "Context access is freehand_context or Both",
  },
  progressUpdates: {
    owner: "preset",
    when: (p) => p.preset !== "stock" && p.preset !== "off",
    needs: "Preset is not Full OMP or Off",
  },
  progressSilentTurns: {
    owner: "progressUpdates",
    when: (p) => effectiveSettingValue(p, "progressUpdates") === "on",
    needs: "Progress updates are On",
  },
  progressSilentSeconds: {
    owner: "progressUpdates",
    when: (p) => effectiveSettingValue(p, "progressUpdates") === "on",
    needs: "Progress updates are On",
  },
  progressMaxReminders: {
    owner: "progressUpdates",
    when: (p) => effectiveSettingValue(p, "progressUpdates") === "on",
    needs: "Progress updates are On",
  },
  contextReminders: {
    owner: "preset",
    when: (p) => p.preset !== "stock" && p.preset !== "off",
    needs: "Preset is not Full OMP or Off",
  },
  contextReminderInterval: {
    owner: "contextReminders",
    when: (p) => effectiveSettingValue(p, "contextReminders") === "periodic",
    needs: "Context reminders are Periodic",
  },
};
/** Explicitly saved parameters that do nothing with these preferences, and what would make them apply. */
export function inactiveSettings(
  prefs: NativePreferences,
  keys: Iterable<NativeSettingKey> = Object.keys(prefs) as NativeSettingKey[],
): { key: NativeSettingKey; needs: string }[] {
  const out: { key: NativeSettingKey; needs: string }[] = [];
  for (const key of keys) {
    const parameter = SETTING_PARAMETERS[key];
    if (!parameter || prefs[key] === undefined || prefs[key] === "inherit") continue;
    if (!parameter.when(prefs)) out.push({ key, needs: parameter.needs });
  }
  return out;
}
export type UiPreferences = {
  telemetryInterval: number;
  statusIndicator: boolean;
  quietStartup: boolean;
  promptCache: boolean;
  uiTelemetry: boolean;
  adaptiveTelemetry: boolean;
  pressureThreshold: number;
} & ResolvedModeSettings;
export function effectiveUi(p: NativePreferences): UiPreferences {
  const preset = presetBundle(p.preset) as { telemetry?: string } | null;
  const telemetry = typeof p.telemetry === "string" && p.telemetry !== "inherit" ? p.telemetry : preset?.telemetry;
  return {
    telemetryInterval: typeof p.telemetryInterval === "number" ? p.telemetryInterval : 8,
    statusIndicator: p.statusIndicator !== false,
    quietStartup: p.quietStartup !== false,
    promptCache: p.promptCache !== false,
    uiTelemetry: telemetry === "ui",
    adaptiveTelemetry: telemetry === "adaptive",
    pressureThreshold: typeof p.pressureThreshold === "number" ? p.pressureThreshold : 60,
    ...resolveModeSettings(p),
  };
}
export function loadMode(
  p: NativePreferences,
  env = process.env.OMP_FREEHAND_DISCOVERABLE,
): "essential" | "discoverable" {
  return env === "1"
    ? "discoverable"
    : env === "0"
      ? "essential"
      : p.discovery === "discoverable"
        ? "discoverable"
        : "essential";
}
// The selected legacy row is already exact-model matched by the caller.
// Native preferences cannot resurrect an unmatched model or create authorization.
export function mergePreferences<
  T extends {
    version: 1;
    profile: string;
    promptMode: string;
    skillMode: string;
    memoryMode: string;
    autoTelemetry: boolean;
    effortGrant: unknown;
    customTools?: string[];
    promptProjectContext?: boolean;
    cues?: CueMode;
    meter?: boolean;
    contextAccess?: ContextAccess;
    transcriptScope?: TranscriptScope;
    compactionMode?: CompactionMode;
    compactionReserve?: number;
    reminders?: RemindersMode;
    ttsr?: TtsrMode;
    intentTracing?: IntentTracingMode;
    bashOutput?: BashOutputMode;
    autoPrune?: AutoPruneMode;
    meterStyle?: MeterStyle;
    editTiming?: EditTiming;
  },
>(base: T | null | undefined, unmatched: boolean, p: NativePreferences): T | null | undefined {
  if (unmatched) return undefined;
  const overrideKeys = [
    "preset",
    "promptMode",
    "toolProfile",
    "skillMode",
    "memoryMode",
    "telemetry",
    "cues",
    "contextAccess",
    "transcriptScope",
    "compaction",
    "compactionReserve",
    "promptProjectContext",
    "reminders",
    "ttsr",
    "intentTracing",
    "bashOutput",
    "autoPrune",
    "meterStyle",
    "editTiming",
  ] as const;
  const hasOverride = overrideKeys.some((k) => {
    const v = p[k];
    return v !== undefined && v !== "inherit";
  });
  if (!hasOverride) return base;
  const original =
    base ??
    ({
      version: 1,
      profile: "context",
      promptMode: "normal",
      skillMode: "full",
      memoryMode: "native",
      autoTelemetry: false,
      effortGrant: null,
    } as T);
  const preset = presetBundle(p.preset);
  const out: {
    profile: string;
    promptMode: string;
    skillMode: string;
    memoryMode: string;
    autoTelemetry: boolean;
    effortGrant: unknown;
    [key: string]: unknown;
  } = { ...original, ...preset };
  if (p.promptMode && p.promptMode !== "inherit") out.promptMode = String(p.promptMode);
  if (p.toolProfile && p.toolProfile !== "inherit")
    out.profile = p.toolProfile === "native" ? "context" : String(p.toolProfile);
  if (p.skillMode && p.skillMode !== "inherit") out.skillMode = String(p.skillMode);
  if (p.memoryMode && p.memoryMode !== "inherit") out.memoryMode = String(p.memoryMode);
  if (p.telemetry && p.telemetry !== "inherit") {
    out.telemetry = p.telemetry;
    out.autoTelemetry = p.telemetry === "auto" || p.telemetry === "meter";
    out.meter = p.telemetry === "meter";
  }
  if (p.cues === "on" || p.cues === "off") out.cues = p.cues;
  if (p.contextAccess === "tool" || p.contextAccess === "file" || p.contextAccess === "both")
    out.contextAccess = p.contextAccess;
  if (p.transcriptScope === "safe" || p.transcriptScope === "full") out.transcriptScope = p.transcriptScope;
  if (p.compaction === "native" || p.compaction === "last-resort" || p.compaction === "freehand")
    out.compactionMode = p.compaction;
  if (typeof p.promptProjectContext === "boolean") out.promptProjectContext = p.promptProjectContext;
  if (p.reminders === "native" || p.reminders === "off") out.reminders = p.reminders;
  if (p.ttsr === "native" || p.ttsr === "off") out.ttsr = p.ttsr;
  if (p.intentTracing === "native" || p.intentTracing === "off") out.intentTracing = p.intentTracing;
  if (p.bashOutput === "native" || p.bashOutput === "raw") out.bashOutput = p.bashOutput;
  if (p.autoPrune === "native" || p.autoPrune === "off") out.autoPrune = p.autoPrune;
  if (p.meterStyle === "freehand" || p.meterStyle === "percent") out.meterStyle = p.meterStyle;
  if (p.editTiming === "immediate" || p.editTiming === "cache-aware") out.editTiming = p.editTiming;
  if (p.preset === "off" || p.toolProfile === "off" || base?.profile === "off") out.profile = "off";
  if (out.profile === "off") out.effortGrant = null;
  // Never widen a legacy restricted selection from project-influenced settings;
  // widening requires an explicit user slash command. Native settings can narrow.
  if (base?.profile === "custom" || base?.profile === "bash" || base?.profile === "hybrid") {
    if (out.profile !== "off" && out.profile !== base.profile) out.profile = base.profile;
  }
  return out as T;
}
