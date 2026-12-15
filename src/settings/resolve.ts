// Resolving saved preferences into the mode, reminder, and UI settings the runtime uses.
import { SETTINGS_SCHEMA } from "./schema.ts";
import type { NativeSettingKey, NativeSettingValue, PresetPreferences, RulePreset } from "./schema.ts";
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
  contextReminderRepeat: number;
};
export type MeterStyle = "freehand" | "percent";
export type EditTiming = "immediate" | "cache-aware" | "cold-only";
export type MediaEditsMode = "drop" | "off";
export type ResolvedModeSettings = {
  cues: CueMode;
  meter: boolean;
  meterStyle: MeterStyle;
  editTiming: EditTiming;
  mediaEdits: MediaEditsMode;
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
export function resolveModeSettings(p: PresetPreferences): ResolvedModeSettings {
  const b = presetBundle(p.preset) ?? {};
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
    p.editTiming === "immediate" || p.editTiming === "cache-aware" || p.editTiming === "cold-only"
      ? p.editTiming
      : b.editTiming === "immediate" || b.editTiming === "cache-aware" || b.editTiming === "cold-only"
        ? b.editTiming
        : "immediate";
  const mediaEdits: MediaEditsMode =
    p.mediaEdits === "drop" || p.mediaEdits === "off"
      ? p.mediaEdits
      : b.mediaEdits === "drop" || b.mediaEdits === "off"
        ? b.mediaEdits
        : "drop";
  return {
    cues,
    meter,
    meterStyle,
    editTiming,
    mediaEdits,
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
export function resolveReminderSettings(p: PresetPreferences): ResolvedReminderSettings {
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
    key:
      | "progressSilentTurns"
      | "progressSilentSeconds"
      | "progressMaxReminders"
      | "contextReminderInterval"
      | "contextReminderRepeat",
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
    contextReminderRepeat: numberValue("contextReminderRepeat"),
  };
}
export const DEFAULT_UI = {
  telemetryInterval: 8,
  statusIndicator: true,
  quietStartup: true,
  updateCheck: true,
  promptCache: true,
  uiTelemetry: false,
  adaptiveTelemetry: false,
  pressureThreshold: 60,
  cues: "on" as CueMode,
  meter: false,
  meterStyle: "percent" as MeterStyle,
  editTiming: "immediate" as EditTiming,
  mediaEdits: "drop" as MediaEditsMode,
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
export function effectiveSettingValue(prefs: PresetPreferences, key: NativeSettingKey): NativeSettingValue {
  if (
    key === "progressUpdates" ||
    key === "progressSilentTurns" ||
    key === "progressSilentSeconds" ||
    key === "progressMaxReminders" ||
    key === "contextReminders" ||
    key === "contextReminderInterval" ||
    key === "contextReminderRepeat"
  )
    return resolveReminderSettings(prefs)[key];
  const explicit = prefs[key];
  if (explicit !== undefined && explicit !== "inherit") return explicit;
  const mode = resolvePreferences(prefs);
  const ui = effectiveUi(prefs);
  switch (key) {
    case "toolProfile":
      return mode.profile === "context" ? "native" : mode.profile;
    case "promptMode":
      return mode.promptMode;
    case "skillMode":
      return mode.skillMode;
    case "memoryMode":
      return mode.memoryMode;
    case "mcpMode":
      return mode.mcpMode;
    case "telemetry":
      return mode.meter
        ? "meter"
        : ui.uiTelemetry
          ? "ui"
          : mode.autoTelemetry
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
    case "mediaEdits":
    case "editTiming":
      return mode[key];
    case "telemetryInterval":
      return mode.meter ? 1 : ui.telemetryInterval;
    case "statusIndicator":
    case "quietStartup":
    case "updateCheck":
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
  Record<
    NativeSettingKey,
    { owner: NativeSettingKey | "preset"; when: (prefs: PresetPreferences) => boolean; needs: string }
  >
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
  mediaEdits: {
    owner: "contextAccess",
    when: (p) => effectiveSettingValue(p, "contextAccess") !== "file",
    needs: "Only used while Context access exposes freehand_context (Tool or Tool + file).",
  },
  mcpMode: {
    owner: "contextAccess",
    when: (p) =>
      (effectiveSettingValue(p, "mcpMode") !== "lazy" && effectiveSettingValue(p, "mcpMode") !== "strict") ||
      effectiveSettingValue(p, "contextAccess") !== "file",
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
  contextReminderRepeat: {
    owner: "contextReminders",
    when: (p) => effectiveSettingValue(p, "contextReminders") === "adaptive",
    needs: "Context reminders are Adaptive",
  },
};
/** Explicitly saved parameters that do nothing with these preferences, and what would make them apply. */
export function inactiveSettings(
  prefs: PresetPreferences,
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
  updateCheck: boolean;
  promptCache: boolean;
  uiTelemetry: boolean;
  adaptiveTelemetry: boolean;
  pressureThreshold: number;
} & ResolvedModeSettings;
export function effectiveUi(p: PresetPreferences): UiPreferences {
  const preset = presetBundle(p.preset) as { telemetry?: string } | null;
  const telemetry = typeof p.telemetry === "string" && p.telemetry !== "inherit" ? p.telemetry : preset?.telemetry;
  return {
    telemetryInterval: typeof p.telemetryInterval === "number" ? p.telemetryInterval : 8,
    statusIndicator: p.statusIndicator !== false,
    quietStartup: p.quietStartup !== false,
    updateCheck: p.updateCheck !== false,
    promptCache: p.promptCache !== false,
    uiTelemetry: telemetry === "ui",
    adaptiveTelemetry: telemetry === "adaptive",
    pressureThreshold: typeof p.pressureThreshold === "number" ? p.pressureThreshold : 60,
    ...resolveModeSettings(p),
  };
}
export function loadMode(
  p: PresetPreferences,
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
type ResolvedPreferences = ResolvedModeSettings & {
  profile: string;
  promptMode: string;
  skillMode: string;
  memoryMode: string;
  mcpMode: string;
  autoTelemetry: boolean;
  telemetry?: string;
};
// Native preferences resolved against the selected preset bundle. Preset
// values form the base, explicit non-inherit values win, and anything unset
// keeps the defaults below. Native settings never create an effort grant or
// a custom tool list; those stay session-only commands.
export function resolvePreferences(p: PresetPreferences): ResolvedPreferences {
  const preset = presetBundle(p.preset);
  const out: ResolvedPreferences = {
    profile: "context",
    promptMode: "normal",
    skillMode: "native",
    memoryMode: "native",
    mcpMode: "native",
    autoTelemetry: false,
    ...preset,
    ...resolveModeSettings(p),
  };
  if (p.promptMode && p.promptMode !== "inherit") out.promptMode = String(p.promptMode);
  if (p.toolProfile && p.toolProfile !== "inherit")
    out.profile = p.toolProfile === "native" ? "context" : String(p.toolProfile);
  if (p.skillMode && p.skillMode !== "inherit") out.skillMode = String(p.skillMode);
  if (p.memoryMode && p.memoryMode !== "inherit") out.memoryMode = String(p.memoryMode);
  if (p.mcpMode && p.mcpMode !== "inherit") out.mcpMode = String(p.mcpMode);
  if (p.telemetry && p.telemetry !== "inherit") {
    out.telemetry = String(p.telemetry);
    out.autoTelemetry = p.telemetry === "auto" || p.telemetry === "meter";
  }
  if (p.preset === "off" || p.toolProfile === "off") out.profile = "off";
  return out;
}
