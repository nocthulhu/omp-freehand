import {
  PRESETS,
  RULE_PRESETS,
  SETTINGS_SCHEMA,
  configForTarget,
  effectiveUi,
  resolvePreferences,
  parseCustomPresets,
  resolveReminderSettings,
  resolvedPresetPreferences,
} from "./settings.ts";
import type {
  CustomPresetDefinition,
  CustomPresetMap,
  NativePreferences,
  PresetTarget,
  ResolvedReminderSettings,
  RulePreset,
} from "./settings.ts";
import { SETTING_DOCS } from "./setting-docs.ts";
import type { DocumentedSetting, SettingDoc } from "./setting-docs.ts";

// /freehand explain: why a session is stock, or which preset is active, what it
// effectively runs, and where that differs from the preset it resolved to. Pure:
// it reads its input and never writes settings or calls a model.
type GuidanceInput = {
  target: PresetTarget;
  preferences: NativePreferences;
  active?: {
    profile: string;
    promptMode: string;
    contextAccess: string;
    compactionMode: string;
    telemetry: string;
    editTiming: string;
    editsPaused: boolean;
    promptRouting: string;
  };
};

type ExplainActive = NonNullable<GuidanceInput["active"]>;
type ExplainKey = "toolProfile" | "promptMode" | "contextAccess" | "compaction" | "telemetry" | "editTiming";
type ExplainChoice = { readonly name: string; readonly description: string; readonly detail: string };

// Settings a preset can set, in the order they are compared and reported.
const EXPLAIN_KEYS: readonly ExplainKey[] = [
  "toolProfile",
  "promptMode",
  "contextAccess",
  "compaction",
  "telemetry",
  "editTiming",
];
// Preset bundle fields behind each setting (bundle names differ from setting names).
const EXPLAIN_BUNDLE_FIELDS: Readonly<Record<ExplainKey, readonly string[]>> = {
  toolProfile: ["profile"],
  promptMode: ["promptMode"],
  contextAccess: ["contextAccess"],
  compaction: ["compaction", "compactionMode"],
  telemetry: ["telemetry", "autoTelemetry"],
  editTiming: ["editTiming"],
};
const EXPLAIN_TRY =
  "To try a preset: run /freehand guide in an interactive OMP session, or use /freehand preset <name> for this session only.";

// Freehand's own passive reminders, resolved by settings.ts. Not OMP's todo
// reminders (the `reminders` setting) and not policy cues (the `cues` setting).
// They are added to a model request that is already being sent; no extra inference.
function reminderProgressText(values: ResolvedReminderSettings): string {
  return values.progressUpdates === "on"
    ? `Progress updates On: after ${values.progressSilentTurns} silent responses or ${values.progressSilentSeconds}s of silence, up to ${values.progressMaxReminders} reminders in a row (interactive only).`
    : "Progress updates Off.";
}
function reminderContextText(values: ResolvedReminderSettings, editsPaused = false): string {
  const base =
    values.contextReminders === "adaptive"
      ? `Context reminders Adaptive: when context pressure or reclaimable output crosses the cleanup thresholds.${values.contextReminderRepeat > 0 ? ` Repeats every ${values.contextReminderRepeat} tool rounds while cleanup is still available.` : ""}`
      : values.contextReminders === "periodic"
        ? `Context reminders Periodic: every ${values.contextReminderInterval} tool rounds.`
        : "Context reminders Off.";
  return editsPaused && values.contextReminders !== "off" ? `${base} Not sent while context edits are paused.` : base;
}
/** The resolved Freehand reminder policy and cadence in one plain sentence pair. */
export function reminderPolicyText(values: ResolvedReminderSettings): string {
  return `${reminderProgressText(values)} ${reminderContextText(values)}`;
}

export function explainConfiguration(input: GuidanceInput): string {
  const { target, preferences, active } = input;
  if (target.preset === "stock") {
    return [
      "Freehand explain: this session runs stock OMP.",
      explainWhyStock(target, preferences),
      `Leaves OMP alone: ${SETTING_DOCS.preset.choices.stock.detail}`,
      `Reminders: none (Full OMP). OMP's own todo reminders are unchanged.`,
      EXPLAIN_TRY,
    ].join("\n");
  }
  if (!active) {
    const targetLine =
      target.preset === "inherit"
        ? "Target: none (preset=inherit). An unassigned target inherits OMP's own rules untouched."
        : `Target: ${explainPresetLabel(target.preset, explainCustomPresets(preferences))} from ${explainSourceText(target)}.`;
    return [
      "Freehand explain: no active Freehand state in this session, so Freehand leaves OMP alone here.",
      targetLine,
      `Reminders: ${reminderPolicyText(resolveReminderSettings(resolvedPresetPreferences(preferences, target)))} Separate from OMP todo reminders and policy cues.`,
      EXPLAIN_TRY,
    ].join("\n");
  }
  return explainActive(target, preferences, active);
}

function explainWhyStock(target: PresetTarget, prefs: NativePreferences): string {
  switch (target.source) {
    case "scope": {
      const agents = typeof prefs.agents === "string" ? prefs.agents : SETTINGS_SCHEMA.agents.default;
      return `Why (scope): this agent is not in the agents scope (saved agents=${agents}). Agents not listed run stock OMP.`;
    }
    case "model":
      return `Why (rule): model rule "${target.rule}=stock" selects stock for this session.`;
    case "agent":
      return target.rule === "all"
        ? 'Why (rule): agent rule "all=stock" applies to subagents without their own preset.'
        : `Why (rule): agent rule "${target.rule}=stock" applies to this agent.`;
    case "model-config":
    case "role-config":
      return `Why (config): ${explainSourceText(target)} selects Full OMP.`;
    case "session":
      return "Why (explicit): this session was set to stock with /freehand preset.";
    case "global":
      return "Why (explicit): the saved global preset is stock.";
  }
}

function explainActive(target: PresetTarget, prefs: NativePreferences, active: ExplainActive): string {
  const custom = explainCustomPresets(prefs);
  const name = target.preset;
  const exact = configForTarget(prefs, target);
  const definition: CustomPresetDefinition | undefined =
    exact && exact !== "stock" ? exact : explainIsBuiltIn(name) ? { base: name, overrides: {} } : custom.get(name);

  const reminderValues = resolveReminderSettings(resolvedPresetPreferences(prefs, target));
  const effectiveLines = [
    explainToolsLine(explainToolValue(active.profile), active.contextAccess),
    explainLine("promptMode", active.promptMode),
    explainLine("contextAccess", active.contextAccess),
    explainLine("compaction", active.compactionMode, "description"),
    explainLine("telemetry", active.telemetry),
    explainLine("editTiming", active.editTiming),
    `Reminders (progress): ${reminderProgressText(reminderValues)}`,
    `Reminders (context): ${reminderContextText(reminderValues, active.editsPaused)}`,
    explainEditsLine(active, prefs),
    explainRoutingLine(active.promptRouting),
  ].map((line) => `- ${line}`);
  const lines = ["Freehand explain", explainPresetLine(target, custom), "", "Active now:", ...effectiveLines];
  let unexplained = false;
  if (definition) {
    const comparison = explainComparison(target, definition, prefs, active);
    unexplained = comparison.unexplained;
    lines.push("", ...comparison.lines);
  }
  const checks = explainChecks(active, unexplained);
  if (checks.length) lines.push("", "Checks:", ...checks.map((check) => `- ${check}`));
  return lines.join("\n");
}

function explainSourceText(target: PresetTarget): string {
  switch (target.source) {
    case "model-config":
      return `model config (${target.rule})`;
    case "role-config":
      return `role config (${target.rule})`;
    case "global":
      return "the saved global preset";
    case "session":
      return "this session's /freehand preset";
    case "scope":
      return "the agents scope";
    case "model":
      return `model rule "${target.rule}=${target.preset}"`;
    case "agent":
      return target.rule === "all"
        ? `agent rule "all=${target.preset}" (subagents without their own preset)`
        : `agent rule "${target.rule}=${target.preset}"`;
  }
}

function explainPresetLine(target: PresetTarget, custom: CustomPresetMap): string {
  if (target.preset === "inherit")
    return [
      "Preset: none (preset=inherit). Saved settings and OMP defaults apply.",
      "Nothing assigns a preset here, so OMP's own rules apply except for the saved settings above.",
    ].join("\n");
  const label = explainPresetLabel(target.preset, custom);
  if (target.source === "global")
    return `Preset: ${label}, the saved global preset. No model rule, agent rule, or session preset applies.`;
  return `Preset: ${label}, from ${explainSourceText(target)}.`;
}

function explainPresetLabel(name: string, custom: CustomPresetMap): string {
  if (name === "inherit") return "none (preset=inherit)";
  if (explainIsBuiltIn(name)) return explainName("preset", name);
  const definition = custom.get(name);
  if (!definition) return `${name} (not in the saved custom presets)`;
  const changes = Object.entries(definition.overrides).map(([key, value]) => `${key}=${String(value)}`);
  return `${name} (custom, based on ${explainName("preset", definition.base)}${changes.length ? `: ${changes.join(", ")}` : ""})`;
}

function explainIsBuiltIn(name: string): name is RulePreset {
  return (RULE_PRESETS as readonly string[]).includes(name);
}

function explainCustomPresets(prefs: NativePreferences): CustomPresetMap {
  const parsed = parseCustomPresets(typeof prefs.customPresets === "string" ? prefs.customPresets : "");
  const all = "error" in parsed ? new Map<string, CustomPresetDefinition>() : parsed;
  return all;
}

function explainChoice(key: DocumentedSetting, value: string): ExplainChoice | undefined {
  const doc: SettingDoc = SETTING_DOCS[key];
  return doc.choices?.[value];
}

// A session-chosen custom tool list has no native setting name.
function explainName(key: DocumentedSetting, value: string): string {
  if (key === "toolProfile" && value === "custom") return "Custom list";
  return explainChoice(key, value)?.name ?? value;
}

// One plain-English line: "Label: Choice. What it does."
function explainLine(key: DocumentedSetting, value: string, sentence: "detail" | "description" = "detail"): string {
  const choice = explainChoice(key, value);
  const label = SETTING_DOCS[key].label;
  if (!choice) return `${label}: ${value}.`;
  return `${label}: ${choice.name}. ${sentence === "detail" ? choice.detail : `${choice.description}.`}`;
}

// The internal "context" profile is what toolProfile=native runs. Used on both sides
// of every comparison, so the mapping has to stay identical in each place.
function explainToolValue(profile: string): string {
  return profile === "context" ? "native" : profile;
}

function explainToolsLine(tool: string, contextAccess: string): string {
  if (tool === "custom") return "Tool access: custom list chosen for this session.";
  if ((tool === "native" || tool === "hybrid") && contextAccess === "file") {
    const detail = (explainChoice("toolProfile", tool)?.detail ?? tool).replace(", plus freehand_context.", ".");
    return `Tool access: ${explainName("toolProfile", tool)}. ${detail} freehand_context is not offered while Context access is Transcript file.`;
  }
  return explainLine("toolProfile", tool);
}

function explainEditsLine(active: ExplainActive, prefs: NativePreferences): string {
  const saved = explainSavedText(prefs, "contextEditing");
  let line = explainLine("contextEditing", active.editsPaused ? "paused" : "enabled");
  if (active.editsPaused && saved !== "paused") line += " Paused in this session; saved contextEditing is not paused.";
  if (!active.editsPaused && saved === "paused")
    line += " Saved contextEditing=paused is not in effect in this session.";
  return line;
}

function explainRoutingLine(routing: string): string {
  const note = routing.startsWith("native template")
    ? " The descriptive prompt is applied as a session-only template for this model."
    : "";
  return `Prompt routing: ${routing}.${note}`;
}

function explainSavedText(prefs: NativePreferences, key: keyof NativePreferences): string | undefined {
  const value = prefs[key];
  return typeof value === "string" && value !== "inherit" ? value : undefined;
}

// Whether the preset, or a custom preset's own overrides, sets this setting.
function explainPresetDefines(base: RulePreset, settings: NativePreferences, key: ExplainKey): boolean {
  if (settings[key] !== undefined) return true;
  const bundle = PRESETS[base as keyof typeof PRESETS] as Readonly<Record<string, unknown>> | undefined;
  return EXPLAIN_BUNDLE_FIELDS[key].some((field) => bundle !== undefined && field in bundle);
}

// The values the preset would run with alone, using the same resolve
// functions the session uses, so no separate baseline table exists to drift.
function explainIntendedValues(settings: NativePreferences): Record<ExplainKey, string> {
  const mode = resolvePreferences(settings);
  const ui = effectiveUi(settings);
  // Same precedence as the session's telemetry label: meter, ui, auto, adaptive, manual.
  const telemetry = mode.meter
    ? "meter"
    : ui.uiTelemetry
      ? "ui"
      : mode.autoTelemetry
        ? "auto"
        : ui.adaptiveTelemetry
          ? "adaptive"
          : "manual";
  return {
    toolProfile: explainToolValue(mode.profile),
    promptMode: mode.promptMode,
    contextAccess: mode.contextAccess,
    compaction: mode.compactionMode,
    telemetry,
    editTiming: mode.editTiming,
  };
}

function explainComparison(
  target: PresetTarget,
  definition: CustomPresetDefinition,
  prefs: NativePreferences,
  active: ExplainActive,
): { lines: string[]; unexplained: boolean } {
  const settings: NativePreferences = { ...definition.overrides, preset: definition.base };
  const intended = explainIntendedValues(settings);
  const effective: Record<ExplainKey, string> = {
    toolProfile: explainToolValue(active.profile),
    promptMode: active.promptMode,
    contextAccess: active.contextAccess,
    compaction: active.compactionMode,
    telemetry: active.telemetry,
    editTiming: active.editTiming,
  };
  const presetName = explainIsBuiltIn(target.preset)
    ? explainName("preset", target.preset)
    : `${target.preset} (custom)`;
  const working = target.source === "model-config" || target.source === "role-config";
  const isGlobal = target.source === "global" && !working;
  const differences: string[] = [];
  const notInEffect: string[] = [];
  let unexplained = false;
  for (const key of EXPLAIN_KEYS) {
    const saved =
      working && !(key === "toolProfile" && prefs.toolProfile === "off") ? undefined : explainSavedText(prefs, key);
    const wanted = intended[key];
    const actual = effective[key];
    const defined = explainPresetDefines(definition.base, settings, key);
    if (actual !== wanted) {
      const head = `${SETTING_DOCS[key].label}: ${explainName(key, actual)} instead of ${explainName(key, wanted)}.`;
      if (saved !== undefined && saved === actual) {
        const cause = !defined
          ? `Saved ${key}=${saved} fills a field the ${presetName} preset leaves unset.`
          : isGlobal
            ? `Saved ${key}=${saved} is a global setting and beats the ${presetName} preset.`
            : `Matches saved ${key}=${saved}.`;
        differences.push(`- ${head} ${cause}`);
      } else {
        unexplained = true;
        const note = saved === undefined ? "" : ` Saved ${key}=${saved} is not in effect.`;
        differences.push(
          `- ${head} Not explained by saved settings: a session change or a prompt template may be the cause.${note}`,
        );
      }
    } else if (saved !== undefined && saved !== actual) {
      notInEffect.push(
        !isGlobal && defined
          ? `- Saved ${key}=${saved} is overridden here by the ${presetName} preset, which sets ${SETTING_DOCS[key].label} to ${explainName(key, wanted)}.`
          : `- Saved ${key}=${saved} is not in effect in this session.`,
      );
    }
  }
  differences.push(...explainReminderDifferences(target, definition, prefs, presetName));
  const lines = [
    differences.length
      ? `Compared with the ${presetName} preset:`
      : `Compared with the ${presetName} preset: no differences.`,
    ...differences,
  ];
  if (notInEffect.length) lines.push("", "Saved settings not in effect here:", ...notInEffect);
  return { lines, unexplained };
}

// Reminder policy the preset runs with alone, against the policy this target actually
// gets from the saved settings. A cadence number is compared only while its mode is on,
// so an inactive parameter never shows up as a difference.
const REMINDER_DIFF_KEYS: readonly (keyof ResolvedReminderSettings)[] = [
  "progressUpdates",
  "progressSilentTurns",
  "progressSilentSeconds",
  "progressMaxReminders",
  "contextReminders",
  "contextReminderInterval",
  "contextReminderRepeat",
];
function explainReminderDifferences(
  target: PresetTarget,
  definition: CustomPresetDefinition,
  prefs: NativePreferences,
  presetName: string,
): string[] {
  const intended = resolveReminderSettings({ preset: definition.base, ...definition.overrides });
  const effective = resolveReminderSettings(resolvedPresetPreferences(prefs, target));
  const out: string[] = [];
  for (const key of REMINDER_DIFF_KEYS) {
    const progressCadence =
      key === "progressSilentTurns" || key === "progressSilentSeconds" || key === "progressMaxReminders";
    if (progressCadence && effective.progressUpdates !== "on") continue;
    if (key === "contextReminderInterval" && effective.contextReminders !== "periodic") continue;
    if (key === "contextReminderRepeat" && effective.contextReminders !== "adaptive") continue;
    const wanted = intended[key];
    const actual = effective[key];
    if (actual === wanted) continue;
    const saved = prefs[key];
    const cause =
      target.source === "global" && saved !== undefined && saved !== "inherit"
        ? `Saved ${key}=${String(saved)} is a global setting and beats the ${presetName} preset.`
        : "Not explained by saved settings.";
    out.push(
      `- ${SETTING_DOCS[key].label}: ${explainName(key, String(actual))} instead of ${explainName(key, String(wanted))}. ${cause}`,
    );
  }
  return out;
}

// At most two checks, in priority order; each is a question to verify, not a change to make.
function explainChecks(active: ExplainActive, unexplained: boolean): string[] {
  const checks: string[] = [];
  if (active.editsPaused)
    checks.push(
      "Check that the pause is intended: while edits are paused the model sees the original history, and saved edits apply again only after edits resume.",
    );
  if (active.profile === "bash")
    checks.push(
      `Check that Bash covers file operations. OMP-native delegation and session tools are kept when available; use /freehand tools to see the actual selection.${active.contextAccess === "file" ? " With Transcript file access, check that bash alone can reach the transcript file." : ""}`,
    );
  if (active.editTiming === "cache-aware" && !active.editsPaused && active.contextAccess !== "tool")
    checks.push(
      "Check for held transcript edits: while the cache is warm, cache-aware timing can hold an edit, so an expected transcript edit may not have reached the model yet.",
    );
  if (unexplained)
    checks.push(
      "Check for a session change or a prompt template behind the differences not explained by saved settings.",
    );
  return checks.slice(0, 2);
}
