import { uiAvailable } from "./compat.ts";
import {
  VERSION,
  SETTINGS_SCHEMA,
  validateNativePreferences,
  nativeTextError,
  inactiveSettings,
  SETTING_PARAMETERS,
  PRESET_SPECTRUM,
  effectiveSettingValue,
  getTargetConfig,
  validConfigTarget,
  configuredTargetIds,
  withTargetConfig,
  targetShadowingNotes,
  describeTargetPreset,
  targetDefaultDraft,
  classifyModelInventory,
  PRESET_OVERRIDE_KEYS,
  parseCustomPresets,
  formatCustomPresets,
  customPresetNameError,
  presetReferences,
  renamedPresetReferences,
  presetBaseValue,
  resolveReminderSettings,
} from "./settings.ts";
import type {
  NativePreferences,
  PresetPreferences,
  NativeSettingKey,
  NativeSettingValue,
  RulePreset,
  CustomPresetDefinition,
  ConfigTarget,
  TargetConfig,
  PresetTarget,
  RoutingInventory,
} from "./settings.ts";
import { SETTING_DOCS } from "./setting-docs.ts";
import { openConfigEditor } from "./config-editor.ts";
import { reminderPolicyText } from "./guidance.ts";
import type { ConfigEditorField, ConfigEditorPreset, ConfigEditorResult } from "./config-editor.ts";
import { plural, safeText } from "./format.ts";
import { modelKey } from "./common.ts";
const UI_KEY = "omp-freehand";
export function notifyUI(ctx: any, message: string, level: "info" | "warning" | "error" = "info"): void {
  if (typeof ctx?.ui?.notify !== "function") return;
  try {
    ctx.ui.notify(message, level);
  } catch {
    /* optional UI must not interrupt inference */
  }
}
export function statusLine(s: any, model: string | null) {
  if (s.profile === "off") return "FH: off";
  const grant = s.effortGrant?.modelKey === model ? ` ≤${s.effortGrant.ceiling}` : "";
  const label = s.presetLabel ?? s.preset ?? s.promptMode;
  return `FH: ${label}${grant}${s.editsPaused ? " · paused" : ""}`;
}
export function updateStatus(ctx: any, s: any, model: string | null) {
  if (!uiAvailable(ctx) || typeof ctx.ui.setStatus !== "function") return;
  const next = s.uiPrefs?.statusIndicator === false ? undefined : statusLine(s, model);
  if (s.uiStatusKnown && s.uiStatus === next) return;
  try {
    ctx.ui.setStatus(UI_KEY, next);
    s.uiStatus = next;
    s.uiStatusKnown = true;
  } catch {
    /* optional UI must not interrupt inference */
  }
}
export function clearUI(ctx: any, s?: any) {
  if (uiAvailable(ctx)) {
    try {
      ctx.ui.setStatus?.(UI_KEY, undefined);
    } catch {}
    try {
      ctx.ui.setWidget?.(UI_KEY, undefined);
    } catch {}
  }
  if (s) {
    s.uiStatusKnown = false;
    s.lastUiPulse = undefined;
  }
}
export async function updateUiPulse(ctx: any, s: any, makePulse: () => Promise<string>) {
  if (!uiAvailable(ctx) || typeof ctx.ui.setWidget !== "function") return;
  if (!s.uiPrefs?.uiTelemetry || s.profile === "off") {
    if (s.lastUiPulse !== undefined) {
      try {
        ctx.ui.setWidget(UI_KEY, undefined);
      } catch {}
      s.lastUiPulse = undefined;
    }
    return;
  }
  const count = s.observedTurns;
  if (s.lastUiPulse !== undefined && count - s.lastUiPulse < (s.uiPrefs.telemetryInterval ?? 8)) return;
  try {
    const text = await makePulse();
    ctx.ui.setWidget(UI_KEY, [safeText(text, 320)]);
    s.lastUiPulse = count;
  } catch {
    /* UI-only */
  }
}
// Main-agent-only refresh entry points: subagents never touch the status
// bar or pulse widget; resetUI only drops their cached UI state.
export function refreshStatus(ctx: any, s: any, model: string | null, isMain: boolean): void {
  if (isMain) updateStatus(ctx, s, model);
}
export async function refreshPulse(ctx: any, s: any, isMain: boolean, makePulse: () => Promise<string>): Promise<void> {
  if (isMain) await updateUiPulse(ctx, s, makePulse);
}
export function resetUI(ctx: any, s: any, isMain: boolean): void {
  if (isMain) clearUI(ctx, s);
  else if (s) {
    s.uiStatusKnown = false;
    s.lastUiPulse = undefined;
  }
}
export async function choose(ctx: any, title: string, options: string[]): Promise<string | undefined> {
  if (!uiAvailable(ctx) || typeof ctx.ui.select !== "function") return undefined;
  const value = await ctx.ui.select(title, options);
  return typeof value === "string" && options.includes(value) ? value : undefined;
}
const NATIVE_SETTING_KEYS = (Object.keys(SETTINGS_SCHEMA) as NativeSettingKey[]).filter(
  (key) => key !== "targetConfigs",
);
const ALL_SETTING_SECTION = {
  name: "All settings",
  summary: "review changes across sections together",
  keys: NATIVE_SETTING_KEYS,
} as const;
const SETTING_SECTIONS = [
  {
    name: "Presets & routing",
    summary: "agents, models and custom presets",
    keys: ["customPresets", "agents", "models"],
  },
  {
    name: "Tools & prompt",
    summary: "tool access, prompt, project context, memory tools and shell output",
    keys: ["toolProfile", "promptMode", "promptProjectContext", "memoryMode", "bashOutput"],
  },
  {
    name: "Context editing",
    summary: "context access, transcript scope, tool discovery, timing and policy cues",
    keys: ["contextAccess", "transcriptScope", "discovery", "contextEditing", "mediaEdits", "editTiming", "cues"],
  },
  {
    name: "Compaction",
    summary: "when OMP compacts and prunes history",
    keys: ["compaction", "compactionReserve", "autoPrune"],
  },
  {
    name: "Telemetry & display",
    summary: "pulses, meter, status bar and startup notices",
    keys: [
      "telemetry",
      "meterStyle",
      "telemetryInterval",
      "pressureThreshold",
      "statusIndicator",
      "quietStartup",
      "updateCheck",
    ],
  },
  {
    name: "Reminders",
    summary: "passive progress and context nudges (not OMP todo reminders or cues)",
    keys: [
      "progressUpdates",
      "progressSilentTurns",
      "progressSilentSeconds",
      "progressMaxReminders",
      "contextReminders",
      "contextReminderInterval",
      "contextReminderRepeat",
    ],
  },
  {
    name: "OMP behavior",
    summary: "OMP todo reminders, TTSR, intent tracing and prompt cache",
    keys: ["reminders", "ttsr", "intentTracing", "promptCache"],
  },
  ALL_SETTING_SECTION,
] as const satisfies readonly { name: string; summary: string; keys: readonly NativeSettingKey[] }[];
const FREEHAND_REMINDER_SECTION_INTRO = `<p>Freehand's progress and context reminders are added to a model request that is already being sent, such as the one after tool results. They never start an extra inference. Separate from OMP todo reminders (OMP behavior) and policy cues (Context editing).</p>`;
type SettingSection = { readonly name: string; readonly summary: string; readonly keys: readonly NativeSettingKey[] };
const settingSectionLabel = (section: SettingSection) => `${section.name} — ${section.summary}`;
const escapeHtml = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) =>
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;",
  );
type NativeChoiceDisplay = { readonly name: string; readonly description: string; readonly detail: string };
export type NativeSettingDisplay = {
  readonly label: string;
  readonly help: string;
  readonly choices?: Readonly<Record<string, NativeChoiceDisplay>>;
};
type NativeSettingDisplayMap = {
  readonly [K in NativeSettingKey]: {
    readonly label: string;
    readonly help: string;
  } & ((typeof SETTINGS_SCHEMA)[K] extends { readonly type: "enum"; readonly values: readonly (infer V)[] }
    ? { readonly choices: Readonly<Record<V & string, NativeChoiceDisplay>> }
    : (typeof SETTINGS_SCHEMA)[K] extends { readonly type: "string" }
      ? { readonly choices?: never }
      : (typeof SETTINGS_SCHEMA)[K] extends { readonly type: "boolean" }
        ? { readonly choices: { readonly true: NativeChoiceDisplay; readonly false: NativeChoiceDisplay } }
        : { readonly choices?: never });
};
const NATIVE_SETTING_DISPLAY = SETTING_DOCS satisfies NativeSettingDisplayMap;
function nativeChoiceLabel(key: NativeSettingKey, value: NativeSettingValue, withDescription = true): string {
  const choice = (NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).choices?.[String(value)];
  if (!choice) return typeof value === "boolean" ? (value ? "On" : "Off") : String(value) || "(empty)";
  return withDescription && choice.description ? `${choice.name} — ${choice.description}` : choice.name;
}
export const presetValueLabel = (key: NativeSettingKey, value: NativeSettingValue) =>
  nativeChoiceLabel(key, value, false);
// What a new value changes: the choice's detail, or the setting's help for text and numbers.
function nativeChangeDetail(key: NativeSettingKey, value: NativeSettingValue): string {
  const display = NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay;
  return display.choices?.[String(value)]?.detail ?? display.help;
}
// Picker rows "value — short description", mapped back to the value.
async function chooseDescribed(
  ctx: any,
  title: string,
  key: NativeSettingKey,
  values: readonly string[],
): Promise<string | undefined> {
  const choices = (NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).choices;
  const rows = values.map((value) => ({
    value,
    label: choices?.[value]?.description ? `${value} — ${choices[value].description}` : value,
  }));
  const picked = await choose(
    ctx,
    title,
    rows.map((row) => row.label),
  );
  return rows.find((row) => row.label === picked)?.value;
}
function effectiveNativeSettings(preferences: NativePreferences): Record<NativeSettingKey, NativeSettingValue> {
  const validated = validateNativePreferences(preferences ?? {}).preferences;
  const values = {} as Record<NativeSettingKey, NativeSettingValue>;
  for (const key of NATIVE_SETTING_KEYS) values[key] = validated[key] ?? SETTINGS_SCHEMA[key].default;
  return values;
}
function offeredValues(key: NativeSettingKey): string[] {
  const field = SETTINGS_SCHEMA[key];
  return field.type === "enum" ? [...(field.values as readonly string[])] : [];
}
export function nativeSettingsForm(
  values: Record<NativeSettingKey, NativeSettingValue>,
  section: SettingSection = ALL_SETTING_SECTION,
): string {
  const rows = section.keys.map((key) => {
    const field = SETTINGS_SCHEMA[key],
      display = NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay,
      id = `omp-freehand-${key}`,
      current = values[key] ?? SETTINGS_SCHEMA[key].default;
    const label = `<label for="${id}">${escapeHtml(display.label)}</label>`;
    const help = `<small>${escapeHtml(display.help)}</small>`;
    if (field.type === "enum") {
      const options = offeredValues(key)
        .map(
          (value) =>
            `<option value="${escapeHtml(value)}"${value === current ? " selected" : ""}>${escapeHtml(nativeChoiceLabel(key, value))}</option>`,
        )
        .join("");
      return `<fieldset><p>${label}<select name="${escapeHtml(key)}" id="${id}">${options}</select></p>${help}</fieldset>`;
    }
    if (field.type === "boolean") {
      const selected = current === true ? "true" : "false";
      const options = ["true", "false"]
        .map(
          (value) =>
            `<option value="${value}"${value === selected ? " selected" : ""}>${escapeHtml(nativeChoiceLabel(key, value === "true"))}</option>`,
        )
        .join("");
      return `<fieldset><p>${label}<select name="${escapeHtml(key)}" id="${id}">${options}</select></p>${help}</fieldset>`;
    }
    if (field.type === "string") {
      const placeholder =
        key === "customPresets"
          ? ' placeholder="name=freehand+compaction:native;other=freehand-core+meterStyle:percent"'
          : "";
      return `<fieldset><p>${label}<input type="text" name="${escapeHtml(key)}" id="${id}" value="${escapeHtml(current)}" spellcheck="false"${placeholder}${key === "agents" ? " required" : ""}></p>${help}</fieldset>`;
    }
    return `<fieldset><p>${label}<input type="number" name="${escapeHtml(key)}" id="${id}" value="${escapeHtml(current)}" min="${field.min}" max="${field.max}" step="${field.step}" required></p>${help}</fieldset>`;
  });
  return `<form><h2>Freehand · ${escapeHtml(section.name)}</h2><p>Submit to review changes before saving. Inherit follows your preset. Empty fields keep their saved values.</p>${section.name === "Reminders" || section.name === "All settings" ? FREEHAND_REMINDER_SECTION_INTRO : ""}${rows.join("")}</form>`;
}
export type NativeSettingChange = { key: NativeSettingKey; value: NativeSettingValue };
/** Review lines for saved parameters that would do nothing with these preferences. */
export function inactiveSettingNotes(prefs: PresetPreferences, changed: readonly NativeSettingKey[]): string[] {
  const relevant = (Object.keys(SETTING_PARAMETERS) as NativeSettingKey[]).filter((key) => {
    const owner = SETTING_PARAMETERS[key]!.owner;
    return changed.includes(key) || (owner !== "preset" && changed.includes(owner));
  });
  return inactiveSettings(prefs, relevant).map(
    ({ key, needs }) =>
      `${(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).label} = ${presetValueLabel(key, prefs[key]!)} is saved, but applies only when ${needs}.`,
  );
}
export function formatNativeSettingsReview(
  preferences: NativePreferences,
  changes: readonly NativeSettingChange[],
): string {
  const current = effectiveNativeSettings(preferences);
  return changes
    .map(
      ({ key, value }) =>
        `${(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).label}: ${nativeChoiceLabel(key, current[key], false)} → ${nativeChoiceLabel(key, value, false)}\n  ${nativeChangeDetail(key, value)}`,
    )
    .join("\n");
}
function textErrorWithContext(key: NativeSettingKey, text: string, preferences: NativePreferences): string | null {
  return (
    nativeTextError as unknown as (
      key: NativeSettingKey,
      text: string,
      preferences?: NativePreferences,
    ) => string | null
  )(key, text, preferences);
}
function settingDiagnostic(key: NativeSettingKey, value: unknown, preferences: NativePreferences): string {
  const field = SETTINGS_SCHEMA[key];
  if (field.type === "string")
    return (
      textErrorWithContext(key, typeof value === "string" ? value : String(value), preferences) ?? "Invalid text value."
    );
  if (field.type === "enum") return `Choose one of ${(field.values as readonly string[]).join(", ")}.`;
  if (field.type === "boolean") return "Choose true or false.";
  return `Enter an integer from ${field.min} to ${field.max}${field.step > 1 ? ` in steps of ${field.step}` : ""}.`;
}
export async function editNativeSettings(ctx: any, preferences: NativePreferences): Promise<NativeSettingChange[]> {
  const sections: readonly SettingSection[] = SETTING_SECTIONS;
  let section: SettingSection | undefined = ALL_SETTING_SECTION;
  if (uiAvailable(ctx) && typeof ctx.ui.select === "function") {
    const picked = await choose(ctx, "Freehand · Edit saved features", sections.map(settingSectionLabel));
    section = sections.find((item) => settingSectionLabel(item) === picked);
  }
  if (!section) return [];
  if (typeof ctx?.ui?.formDialog !== "function") {
    const change = await chooseNativeSetting(ctx, preferences, section);
    return change ? [change] : [];
  }
  const current = effectiveNativeSettings(preferences);
  const result = await ctx.ui.formDialog(nativeSettingsForm(current, section));
  if (!result || result.timedOut) return [];
  const data = result.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const submitted: Record<string, unknown> = {};
  for (const key of section.keys) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
    const field = SETTINGS_SCHEMA[key],
      raw = (data as Record<string, unknown>)[key];
    if (raw === undefined) continue;
    if (field.type === "enum") submitted[key] = raw;
    else if (field.type === "boolean") submitted[key] = raw === "true" ? true : raw === "false" ? false : raw;
    else if (field.type === "string") {
      // OMP can supply blanks for omitted text fields. Clearing one rule must
      // not erase other routing or presets; clearing therefore has a word.
      if (typeof raw === "string") {
        const text = raw.trim();
        if (!text) continue;
        submitted[key] = (key === "models" || key === "customPresets") && text.toLowerCase() === "none" ? "" : text;
      } else submitted[key] = raw;
    }
    // Hosts submit an untouched or cleared number input as "": keep the current value.
    else if (typeof raw === "string" && !raw.trim()) continue;
    else submitted[key] = raw;
  }
  const validatedPrefs = validateNativePreferences(preferences ?? {}).preferences;
  // Untouched selectors may refer to existing definitions. Validate the merged
  // state so editing definitions cannot leave those rules dangling.
  const combined = { ...validatedPrefs, ...submitted } as NativePreferences;
  const validated = validateNativePreferences(combined);
  if (validated.status !== "native" || validated.ignored.length) {
    const diagnostics = validated.ignored.map((name) => {
      const key = name as NativeSettingKey;
      return `${key}: ${settingDiagnostic(key, combined[key], combined)}`;
    });
    notifyUI(
      ctx,
      `Invalid Freehand plugin settings submission; no changes saved.${diagnostics.length ? `\n${diagnostics.join("\n")}` : ""}`,
      "warning",
    );
    return [];
  }
  const changes: NativeSettingChange[] = [];
  for (const key of NATIVE_SETTING_KEYS) {
    const value = validated.preferences[key];
    if (value !== undefined && value !== current[key]) changes.push({ key, value });
  }
  return changes;
}
async function chooseNativeSetting(
  ctx: any,
  preferences: NativePreferences,
  section: SettingSection,
): Promise<NativeSettingChange | undefined> {
  if (!uiAvailable(ctx) || typeof ctx.ui.select !== "function") return undefined;
  const prefs = preferences ?? {};
  const rows = section.keys.map((key) => {
    const value = prefs[key] ?? SETTINGS_SCHEMA[key].default;
    return {
      key,
      label: `${NATIVE_SETTING_DISPLAY[key].label} · ${safeText(nativeChoiceLabel(key, value, false), 90)}`,
    };
  });
  const selected = await choose(
    ctx,
    `Freehand · ${section.name}`,
    rows.map((row) => row.label),
  );
  const row = selected === undefined ? undefined : rows.find((item) => item.label === selected);
  if (!row) return undefined;
  const key = row.key,
    field = SETTINGS_SCHEMA[key],
    current = prefs[key] ?? field.default;
  const display = NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay,
    title = `Freehand · ${display.label} — ${display.help}`;
  if (field.type === "enum") {
    const value = await chooseDescribed(ctx, title, key, offeredValues(key));
    return value === undefined || value === current ? undefined : { key, value };
  }
  if (field.type === "boolean") {
    const pick = await chooseDescribed(ctx, title, key, ["true", "false"]);
    if (pick === undefined) return undefined;
    const value = pick === "true";
    return value === current ? undefined : { key, value };
  }
  if (field.type === "string") {
    if (typeof ctx.ui.input !== "function") {
      notifyUI(ctx, "Native text input unavailable; setting unchanged.", "warning");
      return undefined;
    }
    const raw = await ctx.ui.input(title, String(current));
    if (typeof raw !== "string" || !raw.trim()) return undefined;
    const trimmed = raw.trim();
    const text = (key === "models" || key === "customPresets") && trimmed.toLowerCase() === "none" ? "" : trimmed;
    const combined = { ...validateNativePreferences(prefs).preferences, [key]: text } as NativePreferences;
    const error = textErrorWithContext(key, text, combined);
    const checked = validateNativePreferences(combined);
    const failed = error
      ? `${key}: ${error}`
      : checked.ignored.length
        ? `${checked.ignored[0]}: ${settingDiagnostic(checked.ignored[0] as NativeSettingKey, combined[checked.ignored[0] as NativeSettingKey], combined)}`
        : null;
    if (failed) {
      notifyUI(ctx, `${failed} Setting unchanged.`, "warning");
      return undefined;
    }
    return text === current ? undefined : { key, value: text };
  }
  if (typeof ctx.ui.input !== "function") {
    notifyUI(ctx, "Native text input unavailable; setting unchanged.", "warning");
    return undefined;
  }
  const raw = await ctx.ui.input(title, String(current));
  if (raw === null || raw === undefined) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  const value = Number(text);
  if (!Number.isInteger(value) || value < field.min || value > field.max) {
    notifyUI(ctx, `${key} must be an integer between ${field.min} and ${field.max}. Setting unchanged.`, "warning");
    return undefined;
  }
  return value === current ? undefined : { key, value };
}
export async function confirmUI(ctx: any, title: string, message: string): Promise<boolean> {
  return uiAvailable(ctx) && typeof ctx.ui.confirm === "function" && (await ctx.ui.confirm(title, message)) === true;
}
export type SettingsPage = "configs" | "select-model" | "select-role" | "presets" | "advanced" | "guide" | "explain";
export async function chooseSettingsPage(ctx: any): Promise<SettingsPage | undefined> {
  const rows: { label: string; page: SettingsPage }[] = [
    { label: "Targets — configure a Model or Role", page: "configs" },
    { label: "Presets — built-in and saved combinations", page: "presets" },
    { label: "Advanced — routing rules & saved settings", page: "advanced" },
    { label: "Explain the current session", page: "explain" },
    { label: "Try a preset for this session", page: "guide" },
  ];
  const picked = await choose(
    ctx,
    `Freehand ${VERSION} settings`,
    rows.map((row) => row.label),
  );
  return rows.find((row) => row.label === picked)?.page;
}
/** Preview any built-in without writing preferences. */
export async function choosePresetByGoal(ctx: any, current: string): Promise<RulePreset | undefined> {
  const now = safeText(current, 240);
  const rows = PRESET_SPECTRUM.map((preset) => ({
    preset,
    label: `${SETTING_DOCS.preset.choices[preset].name} (${preset}) — ${SETTING_DOCS.preset.choices[preset].description}`,
  }));
  const picked = await choose(
    ctx,
    `Session preset spectrum · now: ${now}`,
    rows.map((item) => item.label),
  );
  const preset = rows.find((item) => item.label === picked)?.preset;
  if (!preset) return undefined;
  const doc = SETTING_DOCS.preset.choices[preset];
  const savedNote =
    preset === "stock"
      ? ""
      : " Saved fields this preset does not set still apply; /freehand explain shows what took effect.";
  const reminders =
    preset === "stock"
      ? "Reminders: none (Full OMP)."
      : `Reminders: ${reminderPolicyText(resolveReminderSettings({ preset }))} Separate from OMP todo reminders and policy cues.`;
  const message = [
    `Now: ${now}`,
    `${doc.name}: ${doc.detail}`,
    reminders,
    `This session only: nothing is saved, and presets never grant reasoning-effort, assistant-editing or extra-tool permissions.${savedNote} /freehand preset auto returns this session to the Agents and Models rules.`,
  ].join("\n\n");
  return (await confirmUI(ctx, `Apply ${doc.name} for this session?`, message)) ? preset : undefined;
}
/** Session-only commands shared by 4 Advanced and the /freehand quick menu.
 * These exact strings are the UI-to-core contract; choosing one never writes saved
 * plugin settings. Each command owns its own preview/confirmation in core. */
export const FREEHAND_SESSION_ACTIONS = [
  { label: "Meter details", command: "meter details", menu: "Meter details — on-demand, no model text" },
  { label: "Edit transcript", command: "transcript edit", menu: "Edit transcript — reversible overlay, preview first" },
  {
    label: "Summarize transcript range",
    command: "transcript range",
    menu: "Summarize transcript range — reversible overlay, preview first",
  },
  {
    label: "Review transcript rollback",
    command: "transcript rollback",
    menu: "Review transcript rollback — review and confirm",
  },
  { label: "Completion check", command: "completion", menu: "Completion check — default off, session-only argv" },
] as const;
export type FreehandSessionCommand = (typeof FREEHAND_SESSION_ACTIONS)[number]["command"];
export async function controlCenter(ctx: any, run: (cmd: string) => Promise<unknown>, s: any) {
  if (!uiAvailable(ctx) || typeof ctx.ui.select !== "function") return run("status");
  const map: Record<string, string> = {
    "Status / diagnostics": "status",
    "Settings workspace — targets, presets, advanced": "settings",
    "Explain the current session": "explain",
    ...Object.fromEntries(FREEHAND_SESSION_ACTIONS.map((action) => [action.menu, action.command] as const)),
    "Try a preset for this session": "guide",
    "Change session preset": "preset",
    "Configure session": "configure",
    "Resource pulse": "pulse",
    "Usage & perf telemetry": "perf",
    "Detailed native usage": "resources",
    "Linked journal accounting": "resources tree",
    "Context explorer": "explore",
    "Reload saved/native preferences": "settings reload",
    "Disable for this session": "off",
  };
  const selection = await choose(
    ctx,
    `Freehand ${VERSION} · ${safeText(s.profile)} / ${safeText(s.promptMode)}`,
    Object.keys(map),
  );
  if (!selection) return;
  if (
    selection.startsWith("Disable") &&
    !(await confirmUI(
      ctx,
      "Disable Freehand",
      "Restore native selection and bypass overlays for this session? Originals and saved edits remain.",
    ))
  )
    return;
  return run(map[selection]);
}

// ---- Preset manager: create, change, rename, duplicate and delete saved custom presets.
// Built-in presets stay read-only; "make an editable copy" starts a custom preset from one.
// Nothing is written here: the caller confirms the review and saves the returned steps in order.
type PresetSaveResult = {
  kind: "save";
  title: string;
  review: string;
  steps: NativeSettingChange[];
  confirmed?: boolean;
  removedPreset?: string;
};
export type PresetManagerResult = PresetSaveResult | { kind: "session"; name: string };
export type PresetDraft = { base: RulePreset; overrides: NativePreferences };
export const PRESET_SECTIONS = SETTING_SECTIONS.filter((section) => section !== ALL_SETTING_SECTION)
  .map((section) => ({ ...section, keys: section.keys.filter((key) => PRESET_OVERRIDE_KEYS.includes(key)) }))
  .filter((section) => section.keys.length > 0);
function choiceFullDetail(choice: NativeChoiceDisplay | undefined): string | undefined {
  if (!choice) return undefined;
  return choice.detail || choice.description;
}
export function configEditorField(key: NativeSettingKey, draft: PresetDraft): ConfigEditorField {
  const field = SETTINGS_SCHEMA[key],
    display = NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay;
  const value = presetBaseValue(draft.base, key);
  const parameter = SETTING_PARAMETERS[key];
  const lead =
    parameter && !parameter.when({ preset: draft.base, ...draft.overrides })
      ? `Inactive now. Applies when ${parameter.needs}.`
      : "";
  const help = lead ? `${lead} ${display.help}` : display.help;
  const common = {
    key,
    label: display.label,
    help,
    base: {
      value: undefined,
      label: `${presetValueLabel(key, value)} · default`,
      description: choiceFullDetail(display.choices?.[String(value)]),
    },
  };
  if (field.type === "number")
    return { ...common, range: { min: field.min, max: field.max, step: field.step, defaultValue: Number(value) } };
  const choices =
    field.type === "boolean" ? [true, false] : offeredValues(key).filter((option) => option !== "inherit");
  return {
    ...common,
    choices: choices.map((option) => ({
      value: option,
      label: presetValueLabel(key, option),
      description: choiceFullDetail(display.choices?.[String(option)]),
    })),
  };
}
export function targetEditorPresets(prefs: NativePreferences, allowStock: boolean): ConfigEditorPreset[] {
  const saved = parseCustomPresets(prefs.customPresets ?? "");
  return [
    ...PRESET_SPECTRUM.filter((base) => allowStock || base !== "stock").map((base) => {
      const doc = SETTING_DOCS.preset.choices[base];
      const config: TargetConfig = base === "stock" ? base : { base, overrides: {} };
      return {
        label: `${doc.name} (${base}) · built-in`,
        detail: `${doc.description}. ${doc.detail}. ${base === "stock" ? "Reminders: none in Full OMP." : `Reminders: ${reminderPolicyText(resolveReminderSettings({ preset: base }))}`}`,
        config,
      };
    }),
    ...("error" in saved
      ? []
      : [...saved].map(([name, config]) => ({
          label: name,
          detail: `Saved preset · based on ${config.base} · ${plural(changeCount(config.overrides), "override")}. Reminders: ${reminderPolicyText(resolveReminderSettings({ preset: config.base, ...config.overrides }))}`,
          config,
        }))),
  ];
}
const BASE_SENTINEL = "base";
const baseLabel = (base: RulePreset, key: NativeSettingKey) =>
  `same as ${base} (${presetValueLabel(key, presetBaseValue(base, key))})`;
const changeCount = (overrides: NativePreferences, keys: readonly NativeSettingKey[] = PRESET_OVERRIDE_KEYS) =>
  keys.filter((key) => overrides[key] !== undefined).length;
async function askPresetName(
  ctx: any,
  title: string,
  suggestion: string,
  taken: Iterable<string>,
): Promise<string | undefined> {
  if (typeof ctx?.ui?.input !== "function") {
    notifyUI(ctx, "Text input is unavailable in this OMP session; preset unchanged.", "warning");
    return undefined;
  }
  const names = [...taken];
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = await ctx.ui.input(title, suggestion);
    if (raw === null || raw === undefined) return undefined;
    const name = String(raw).trim().toLowerCase() || suggestion;
    const error = customPresetNameError(name, names);
    if (!error) return name;
    notifyUI(ctx, `Preset name "${safeText(name, 64)}" not accepted: ${error}`, "warning");
  }
  return undefined;
}
function uniqueName(stem: string, taken: Iterable<string>): string {
  const names = new Set(taken);
  const clean = stem.replace(/[^a-z0-9_-]/g, "-").slice(0, 58) || "preset";
  if (!names.has(clean) && !customPresetNameError(clean)) return clean;
  for (let i = 2; ; i++) if (!names.has(`${clean}-${i}`)) return `${clean}-${i}`;
}
/** Review lines: base and every setting that differs between two definitions. */
export function presetDiff(
  before: CustomPresetDefinition | undefined,
  after: CustomPresetDefinition,
  showEffective = false,
): string[] {
  const lines: string[] = [];
  if (!before || before.base !== after.base) lines.push(`Based on: ${before ? `${before.base} → ` : ""}${after.base}`);
  for (const key of PRESET_OVERRIDE_KEYS) {
    const was = before?.overrides[key],
      now = after.overrides[key];
    if (was === now && before?.base === after.base) continue;
    if (
      was === undefined &&
      now === undefined &&
      (!showEffective || !before || presetBaseValue(before.base, key) === presetBaseValue(after.base, key))
    )
      continue;
    const label = (NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).label;
    const from = !before ? undefined : was === undefined ? baseLabel(before.base, key) : presetValueLabel(key, was);
    const to = now === undefined ? baseLabel(after.base, key) : presetValueLabel(key, now);
    if (from !== to) lines.push(from === undefined ? `${label}: ${to}` : `${label}: ${from} → ${to}`);
  }
  return lines;
}
function targetSectionForm(heading: string, draft: PresetDraft, section: SettingSection): string {
  const rows = section.keys.map((key) => {
    const field = SETTINGS_SCHEMA[key],
      display = NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay,
      id = `omp-freehand-target-${key}`;
    const current = draft.overrides[key];
    const label = `<label for="${id}">${escapeHtml(display.label)}</label>`;
    const help = `<small>${escapeHtml(display.help)}</small>`;
    if (field.type === "number") {
      return `<fieldset><p>${label}<input type="number" name="${escapeHtml(key)}" id="${id}" value="${current === undefined ? "" : escapeHtml(current)}" placeholder="${escapeHtml(presetBaseValue(draft.base, key))}" min="${field.min}" max="${field.max}" step="${field.step}"></p><p>${help} Leave empty for ${escapeHtml(baseLabel(draft.base, key))}.</p></fieldset>`;
    }
    const values =
      field.type === "boolean" ? ["true", "false"] : offeredValues(key).filter((value) => value !== "inherit");
    const selected = current === undefined ? BASE_SENTINEL : String(current);
    const options = [
      `<option value="${BASE_SENTINEL}"${selected === BASE_SENTINEL ? " selected" : ""}>${escapeHtml(baseLabel(draft.base, key))}</option>`,
      ...values.map(
        (value) =>
          `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(nativeChoiceLabel(key, field.type === "boolean" ? value === "true" : value))}</option>`,
      ),
    ].join("");
    return `<fieldset><p>${label}<select name="${escapeHtml(key)}" id="${id}">${options}</select></p><p>${help}</p></fieldset>`;
  });
  return `<form><h2>Freehand · ${escapeHtml(heading)} · ${escapeHtml(section.name)}</h2><p>Based on ${escapeHtml(draft.base)}. "Same as ${escapeHtml(draft.base)}" keeps the base value. Nothing is saved until you review.</p>${section.name === "Reminders" ? FREEHAND_REMINDER_SECTION_INTRO : ""}${rows.join("")}</form>`;
}
// One submitted value: undefined removes the override, null rejects the submission.
function targetFieldValue(key: NativeSettingKey, raw: unknown): NativeSettingValue | undefined | null {
  const field = SETTINGS_SCHEMA[key];
  if (raw === BASE_SENTINEL) return undefined;
  if (field.type === "number") {
    if (typeof raw === "string" && !raw.trim()) return undefined;
    const n = typeof raw === "number" ? raw : Number(String(raw).trim());
    return Number.isInteger(n) && n >= field.min && n <= field.max ? n : null;
  }
  if (field.type === "boolean")
    return raw === true || raw === "true" ? true : raw === false || raw === "false" ? false : null;
  return typeof raw === "string" &&
    "values" in field &&
    raw !== "inherit" &&
    (field.values as readonly string[]).includes(raw)
    ? raw
    : null;
}
// One section of a target's features: a form when the host offers one, otherwise a picker per field.
async function editTargetSection(
  ctx: any,
  heading: string,
  draft: PresetDraft,
  section: SettingSection,
): Promise<NativePreferences | undefined> {
  const overrides: NativePreferences = { ...draft.overrides };
  if (typeof ctx?.ui?.formDialog === "function") {
    const result = await ctx.ui.formDialog(targetSectionForm(heading, draft, section));
    if (!result || result.timedOut) return undefined;
    const data = result.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
    const errors: string[] = [];
    const submitted = new Map<string, unknown>(Object.entries(data));
    for (const key of section.keys) {
      if (!submitted.has(key)) continue;
      const submittedValue = submitted.get(key);
      const value = targetFieldValue(key, submittedValue);
      if (value === null) {
        errors.push(`${key}: ${settingDiagnostic(key, submittedValue, {})}`);
        continue;
      }
      if (value === undefined) delete overrides[key];
      else overrides[key] = value;
    }
    if (errors.length) {
      notifyUI(ctx, `${heading} unchanged: ${errors.join(" | ")}`, "warning");
      return undefined;
    }
    return overrides;
  }
  const rows = section.keys.map((key) => ({
    key,
    label: `${(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).label} · ${overrides[key] === undefined ? baseLabel(draft.base, key) : presetValueLabel(key, overrides[key]!)}`,
  }));
  const picked = await choose(
    ctx,
    `Freehand · ${heading} · ${section.name}`,
    rows.map((row) => row.label),
  );
  const key = rows.find((row) => row.label === picked)?.key;
  if (!key) return undefined;
  const field = SETTINGS_SCHEMA[key];
  const title = `${heading} · ${(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).label}`;
  let raw: unknown;
  if (field.type === "number") {
    if (typeof ctx?.ui?.input !== "function") {
      notifyUI(ctx, "Text input is unavailable; configuration unchanged.", "warning");
      return undefined;
    }
    raw = await ctx.ui.input(
      `${title} (${field.min}-${field.max}; empty = ${baseLabel(draft.base, key)})`,
      overrides[key] === undefined ? "" : String(overrides[key]),
    );
    if (raw === null || raw === undefined) return undefined;
  } else {
    const values =
      field.type === "boolean" ? ["true", "false"] : offeredValues(key).filter((value) => value !== "inherit");
    const options = [
      { value: BASE_SENTINEL, label: baseLabel(draft.base, key) },
      ...values.map((value) => ({
        value,
        label: nativeChoiceLabel(key, field.type === "boolean" ? value === "true" : value),
      })),
    ];
    const choice = await choose(
      ctx,
      title,
      options.map((option) => option.label),
    );
    raw = options.find((option) => option.label === choice)?.value;
    if (raw === undefined) return undefined;
  }
  const value = targetFieldValue(key, raw);
  if (value === null) {
    notifyUI(ctx, `${heading} unchanged: ${settingDiagnostic(key, raw, {})}`, "warning");
    return undefined;
  }
  if (value === undefined) delete overrides[key];
  else overrides[key] = value;
  return overrides;
}
// The RPC feature editor: pick a section, change its values, then review or cancel.
async function editTargetFeatures(ctx: any, heading: string, start: PresetDraft): Promise<PresetDraft | undefined> {
  let draft: PresetDraft = { base: start.base, overrides: { ...start.overrides } };
  for (let step = 0; step < 60; step++) {
    const rows: { label: string; run: () => Promise<"review" | "cancel" | void> }[] = [
      ...PRESET_SECTIONS.map((section) => ({
        label: `${section.name} · ${changeCount(draft.overrides, section.keys) ? `${plural(changeCount(draft.overrides, section.keys), "change")}` : `same as ${draft.base}`}`,
        run: async () => {
          const next = await editTargetSection(ctx, heading, draft, section);
          if (next) draft = { ...draft, overrides: next };
        },
      })),
      { label: "Review and save", run: async () => "review" },
      { label: "Cancel — keep the saved configs unchanged", run: async () => "cancel" },
    ];
    const picked = await choose(
      ctx,
      `Freehand · ${heading} (based on ${draft.base}, ${plural(changeCount(draft.overrides), "change")})`,
      rows.map((row) => row.label),
    );
    const row = rows.find((item) => item.label === picked);
    if (!row) return undefined;
    const outcome = await row.run();
    if (outcome === "cancel") return undefined;
    if (outcome === "review") return draft;
  }
  return undefined;
}
function presetSave(title: string, lines: string[], steps: NativeSettingChange[]): PresetSaveResult {
  return { kind: "save", title, review: lines.join("\n"), steps };
}
function withEntry(
  presets: ReadonlyMap<string, CustomPresetDefinition>,
  after: string | undefined,
  name: string,
  definition: CustomPresetDefinition,
): Map<string, CustomPresetDefinition> {
  const out = new Map<string, CustomPresetDefinition>();
  if (after === undefined) for (const [key, value] of presets) out.set(key, value);
  for (const [key, value] of presets) {
    if (after === undefined) break;
    out.set(key, value);
    if (key === after) out.set(name, definition);
  }
  if (!out.has(name)) out.set(name, definition);
  return out;
}
// ---- Saved-library mutations shared by the RPC preset manager and the settings workspace.
// Rename is an ordered, non-atomic write: add the new definition, rewrite every reference,
// then remove the old definition. If a middle step fails, reopen settings to reconcile.
function buildPresetRename(
  prefs: NativePreferences,
  presets: ReadonlyMap<string, CustomPresetDefinition>,
  name: string,
  next: string,
  references: readonly string[],
): PresetManagerResult {
  const definition = presets.get(name)!;
  const both = withEntry(presets, name, next, definition);
  const final = new Map([...both].filter(([key]) => key !== name));
  const refs = renamedPresetReferences(prefs, name, next);
  const refSteps = (Object.entries(refs) as [NativeSettingKey, string][]).map(([key, value]) => ({ key, value }));
  const steps: NativeSettingChange[] = refSteps.length
    ? [
        { key: "customPresets", value: formatCustomPresets(both) },
        ...refSteps,
        { key: "customPresets", value: formatCustomPresets(final) },
      ]
    : [{ key: "customPresets", value: formatCustomPresets(final) }];
  const sessionPinned = references.some((r) => r.includes("active session"));
  return presetSave(
    `Rename preset ${name}`,
    [
      `Rename ${name} → ${next}`,
      ...refSteps.map(
        (step) =>
          `${(NATIVE_SETTING_DISPLAY[step.key] as NativeSettingDisplay).label}: ${String(prefs[step.key])} → ${step.value}`,
      ),
      ...(refSteps.length
        ? [
            "Note: rename writes in ordered steps (add new, rewrite rules, remove old) and is not atomic; if a step fails, reopen settings to reconcile.",
          ]
        : []),
      ...(sessionPinned
        ? [
            "Active session pins (/freehand preset) are not auto-migrated; run /freehand preset auto or re-select in pinned sessions.",
          ]
        : []),
    ],
    steps,
  );
}
// Delete is blocked while any saved rule, default, or live session pin still names the preset.
// The returned removedPreset metadata lets the workspace recheck references after review.
function buildPresetDelete(
  _prefs: NativePreferences,
  presets: ReadonlyMap<string, CustomPresetDefinition>,
  name: string,
  references: readonly string[],
): PresetManagerResult | { blocked: string } {
  if (references.length)
    return {
      blocked: `Preset ${name} is still used by ${references.join(", ")}. Change those first in Targets or Advanced routing rules, or rename the preset instead.`,
    };
  const definition = presets.get(name)!;
  const result = presetSave(
    `Delete preset ${name}`,
    [`Delete preset ${name} (based on ${definition.base}, ${plural(changeCount(definition.overrides), "change")}).`],
    [{ key: "customPresets", value: formatCustomPresets(new Map([...presets].filter(([key]) => key !== name))) }],
  );
  return { ...result, removedPreset: name };
}
function buildSnapshotSave(
  prefs: NativePreferences,
  draft: PresetDraft,
  name: string,
  label: string,
  confirmed?: boolean,
): PresetManagerResult | { error: string } {
  const presets = parseCustomPresets(prefs.customPresets ?? "");
  if ("error" in presets) return presets;
  const err = customPresetNameError(name, [...presets.keys()]);
  if (err) return { error: err };
  // Save feature values only. A named preset has no model or role identity.
  const prefsToSave = { preset: draft.base, ...draft.overrides };
  const overrides: NativePreferences = {};
  for (const key of PRESET_OVERRIDE_KEYS) overrides[key] = effectiveSettingValue(prefsToSave, key);
  presets.set(name, { base: draft.base, overrides });
  return {
    ...presetSave(
      `Save preset ${name}`,
      [
        `Save ${label} as ${name} (based on ${draft.base}).`,
        "All inherited rows are frozen at today's effective base values (by-value copy; future edits to this target or base will not change the saved preset).",
        `Reminders frozen with this preset: ${reminderPolicyText(resolveReminderSettings({ preset: draft.base, ...draft.overrides }))}`,
        "Working configurations, existing presets, and routing stay unchanged.",
        "Apply this preset to any model or role from that configuration's editor.",
      ],
      [{ key: "customPresets", value: formatCustomPresets(presets) }],
    ),
    confirmed,
  };
}
async function saveConfigSnapshot(
  ctx: any,
  prefs: NativePreferences,
  draft: PresetDraft,
  label: string,
): Promise<PresetManagerResult | undefined> {
  const presets = parseCustomPresets(prefs.customPresets ?? "");
  if ("error" in presets) {
    notifyUI(ctx, presets.error, "warning");
    return undefined;
  }
  const name = await askPresetName(
    ctx,
    `Save ${label} as a new preset (lowercase letters, digits, - or _)`,
    uniqueName(`my-${draft.base}`, presets.keys()),
    presets.keys(),
  );
  if (!name) return undefined;
  const built = buildSnapshotSave(prefs, draft, name, label);
  if ("error" in built) {
    notifyUI(ctx, built.error, "warning");
    return undefined;
  }
  return built;
}
const TARGET_PRECEDENCE_NOTE =
  "When both match, a model config takes precedence over a role config (they do not merge), including after a fallback. An agent's own roles (main and /tan clones: default; sub-agent: its spawn role, name, then definition @role) match whatever model it runs.";
export function buildTargetReviewLines(
  prefs: NativePreferences,
  target: ConfigTarget,
  before: TargetConfig | undefined,
  defaults: PresetDraft,
  definition: TargetConfig | undefined,
  roleModels?: Readonly<Record<string, string>>,
): string[] {
  const label = `${target.kind} ${target.id}`;
  const core =
    definition === undefined
      ? [
          "Remove this exact configuration. The target falls back to Models and Agents rules, and runs stock OMP when none assigns a preset.",
        ]
      : definition === "stock"
        ? ["Use Full OMP (stock) for this target; Freehand stays out completely (no hooks or overrides)."]
        : [
            ...(!before
              ? ["Create an exact config for this target (routing rules will no longer apply)."]
              : before === "stock"
                ? ["Replace Full OMP with an active configuration."]
                : []),
            ...presetDiff(before === "stock" ? undefined : (before ?? defaults), definition, true),
            `Reminders: ${reminderPolicyText(resolveReminderSettings({ preset: definition.base, ...definition.overrides }))}`,
            ...inactiveSettingNotes({ preset: definition.base, ...definition.overrides }, PRESET_OVERRIDE_KEYS),
            ...(Object.keys(definition.overrides).length === 0
              ? [
                  `Even with every field same as ${definition.base}, this exact config document still shadows routing rules. Reset this target to routing to remove it.`,
                ]
              : []),
          ];
  const shadow = definition !== undefined ? targetShadowingNotes(prefs, target, roleModels) : [];
  return [
    ...core,
    ...shadow,
    `Only ${label} changes. Presets and other configs stay unchanged.`,
    TARGET_PRECEDENCE_NOTE,
  ];
}
export function saveTargetConfig(
  ctx: any,
  prefs: NativePreferences,
  target: ConfigTarget,
  label: string,
  definition: TargetConfig | undefined,
  title: string,
  review: string[],
  confirmed?: boolean,
): PresetManagerResult | undefined {
  try {
    const value = withTargetConfig(prefs, target, definition);
    if (value === prefs.targetConfigs) return undefined;
    const footer = review.some((line) => line.includes(`Only ${label} changes.`))
      ? []
      : [`Only ${label} changes. Presets and other configs stay unchanged.`, TARGET_PRECEDENCE_NOTE];
    return { ...presetSave(title, [...review, ...footer], [{ key: "targetConfigs", value }]), confirmed };
  } catch (e) {
    notifyUI(ctx, String(e), "warning");
    return undefined;
  }
}
// ---- Workspace draft completion.
// The settings workspace opens the same config editor as the RPC flows; these helpers turn a
// terminal editor result into a saveable PresetManagerResult without a second confirm when the
// editor already confirmed. Each writes only its own document key.

// Terminal result for a single model/role target config. Reused by manageTargetConfigs (RPC)
// and the workspace edit-target action. Snapshot saves a named preset; save writes only that
// target's key inside targetConfigs via withTargetConfig.
async function finishTargetDraft(
  ctx: any,
  prefs: NativePreferences,
  target: ConfigTarget,
  terminal: ConfigEditorResult,
  before: TargetConfig | undefined,
  defaults: PresetDraft,
  roleModels?: Readonly<Record<string, string>>,
): Promise<PresetManagerResult | undefined> {
  if (terminal.action === "cancel") return undefined;
  if (terminal.action === "snapshot")
    return saveConfigSnapshot(ctx, prefs, terminal.config, `${target.kind} ${target.id} draft`);
  const definition = terminal.config;
  const review = buildTargetReviewLines(prefs, target, before, defaults, definition, roleModels);
  return saveTargetConfig(
    ctx,
    prefs,
    target,
    `${target.kind} ${target.id}`,
    definition,
    `Save config for ${target.kind} ${target.id}`,
    review,
    terminal.confirmed,
  );
}

// Structural discriminant for the workspace action union owned by settings-workspace.ts.
// Kept local so ui.ts has no runtime import of a not-yet-built module; a type-only import is
// erased at build time anyway.
export type WorkspaceDraftAction = {
  kind: "edit-target";
  target: ConfigTarget;
  result: ConfigEditorResult;
  before?: TargetConfig;
  defaults?: PresetDraft;
};

// Complete one workspace draft editor result. The caller (settings-workspace.ts) owns the
// snapshot/inventory/active context and the initial tab; this only turns the terminal editor
// result into saveable steps. Returns undefined for cancel/no-op.
export async function finishWorkspaceDraft(
  ctx: any,
  prefs: NativePreferences,
  action: WorkspaceDraftAction,
  roleModels?: Readonly<Record<string, string>>,
): Promise<PresetManagerResult | undefined> {
  const before = action.before ?? getTargetConfig(prefs, action.target);
  const defaults = action.defaults ?? targetDefaultDraft();
  return finishTargetDraft(ctx, prefs, action.target, action.result, before, defaults, roleModels);
}

// Rename or delete a saved preset from the workspace. Pins come from the optional active
// session pin map; both rename and delete are blocked while any pin/reference is active.
// Delete returns removedPreset metadata so core can recheck references after review.
export async function workspacePresetAction(
  ctx: any,
  prefs: NativePreferences,
  name: string,
  action: "rename" | "delete",
  activeSessionPins?: ReadonlyMap<string, string> | Iterable<string>,
): Promise<PresetManagerResult | undefined> {
  const parsed = parseCustomPresets(prefs.customPresets ?? "");
  if ("error" in parsed) {
    notifyUI(ctx, parsed.error, "warning");
    return undefined;
  }
  if (!parsed.has(name)) {
    notifyUI(ctx, `Preset ${name} no longer exists.`, "warning");
    return undefined;
  }
  const references = presetReferences(prefs, name, activeSessionPins);
  if (action === "rename") {
    // Rename is allowed even when referenced: it rewrites refs in ordered steps. Only active
    // session pins block rename, because live pins are not auto-migrated.
    const sessionPinned = references.some((r) => r.includes("active session"));
    if (sessionPinned) {
      notifyUI(
        ctx,
        `Preset ${name} has active session pins. Run /freehand preset auto or re-select in pinned sessions before renaming.`,
        "warning",
      );
      return undefined;
    }
    const next = await askPresetName(
      ctx,
      `New name for ${name}`,
      uniqueName(`${name}-2`, parsed.keys()),
      parsed.keys(),
    );
    if (!next) return undefined;
    return buildPresetRename(prefs, parsed, name, next, references);
  }
  // Delete blocks on every reference, including active pins.
  const built = buildPresetDelete(prefs, parsed, name, references);
  if ("blocked" in built) {
    notifyUI(ctx, built.blocked, "warning");
    return undefined;
  }
  return built;
}
/** RPC fallback for Targets: pick a model or role, then apply a preset, edit its features, save it as a preset, or reset it to routing. */
export async function manageTargetConfigs(
  ctx: any,
  prefs: NativePreferences,
  inventory: RoutingInventory,
  kind?: "model" | "role",
  active?: PresetTarget,
): Promise<PresetManagerResult | undefined> {
  const current = modelKey(ctx);
  let picked: "model" | "role" | undefined = kind;
  if (!picked) {
    const choice = await choose(ctx, "Freehand · Configure", [
      "Roles — config for a model role",
      "Models — exact config for one model",
    ]);
    picked = choice?.startsWith("Roles") ? "role" : choice ? "model" : undefined;
  }
  if (!picked) return undefined;
  const scope: "model" | "role" = picked;
  const modelInv = classifyModelInventory(inventory.models);
  const discovered = scope === "role" ? [...(inventory.roles ?? [])] : modelInv.valid;
  const known = new Set(discovered);
  const ids = [
    ...new Set([
      ...(scope === "model" && current ? [current] : []),
      ...configuredTargetIds(prefs, scope),
      ...discovered,
    ]),
  ].filter((id) => validConfigTarget({ kind: scope, id }));
  if (!ids.length) {
    const bareHint =
      scope === "model" && modelInv.bare.length
        ? ` (${modelInv.bare.length} bare model ID(s) lack provider/id — use Advanced › Models rules for glob matching.)`
        : "";
    notifyUI(ctx, `OMP reports no ${scope} identities in this session.${bareHint}`, "info");
    return undefined;
  }
  const rows = ids.map((id) => {
    const config = getTargetConfig(prefs, { kind: scope, id });
    const bound = scope === "role" ? ` → ${inventory.roleModels?.[id] ?? "no model bound"}` : "";
    const tail = id === current ? " · current" : known.has(id) ? "" : " · not currently listed by OMP";
    return { id, label: `${id}${bound} [${describeTargetPreset(prefs, config) ?? "routing"}]${tail}` };
  });
  const selected = await choose(
    ctx,
    `Freehand · Select ${scope}`,
    rows.map((row) => row.label),
  );
  const row = rows.find((item) => item.label === selected);
  if (!row) return undefined;
  const target: ConfigTarget = { kind: scope, id: row.id };
  const label = `${scope} ${target.id}`;
  const before = getTargetConfig(prefs, target);
  const defaults = targetDefaultDraft();
  const roleModels = inventory.roleModels;
  const note = active?.source === "session" ? "Current session uses a temporary preset instead." : undefined;
  const fullNote = [note, ...targetShadowingNotes(prefs, target, roleModels)].filter(Boolean).join(" ");
  const effectiveSource = active
    ? `${active.preset} (${active.source}${active.rule ? `: ${active.rule}` : ""})`
    : undefined;
  const terminal = await openConfigEditor(ctx, {
    title: `${scope === "model" ? "Model" : "Role"}: ${target.id}`,
    note: fullNote || undefined,
    effectiveSource,
    start: before,
    defaults,
    sections: PRESET_SECTIONS,
    field: configEditorField,
    presets: targetEditorPresets(prefs, true),
    supportsInheritance: true,
    supportsSnapshot: true,
    reviewLines: (next) => buildTargetReviewLines(prefs, target, before, defaults, next, roleModels),
  });
  if (terminal) return finishTargetDraft(ctx, prefs, target, terminal, before, defaults, roleModels);
  const choices = ["Apply a preset", "Edit features", "Save as a preset", ...(before ? ["Reset to routing"] : [])];
  const action = await choose(ctx, `Freehand · ${label}`, choices);
  if (action === "Reset to routing")
    return saveTargetConfig(
      ctx,
      prefs,
      target,
      label,
      undefined,
      `Reset ${label} to routing`,
      buildTargetReviewLines(prefs, target, before, defaults, undefined, roleModels),
    );
  if (action === "Apply a preset") {
    const options = targetEditorPresets(prefs, true);
    const chosen = await choose(
      ctx,
      `Preset for ${label}`,
      options.map((option) => option.label),
    );
    const entry = options.find((option) => option.label === chosen);
    if (!entry) return undefined;
    const { label: name, config: definition } = entry;
    return saveTargetConfig(ctx, prefs, target, label, definition, `Apply preset to ${label}`, [
      `Replace its feature configuration with ${name}.`,
      ...(definition === "stock"
        ? ["Reminders: none in Full OMP."]
        : [
            `Reminders: ${reminderPolicyText(resolveReminderSettings({ preset: (definition as PresetDraft).base, ...(definition as PresetDraft).overrides }))}`,
            ...presetDiff(
              before === "stock" ? undefined : (before as PresetDraft | undefined),
              definition as PresetDraft,
            ),
          ]),
    ]);
  }
  if (action !== "Edit features" && action !== "Save as a preset") return undefined;
  if (before === "stock") {
    notifyUI(
      ctx,
      "Full OMP bypasses Freehand. Apply an active preset before editing or saving its feature configuration.",
      "info",
    );
    return undefined;
  }
  const draft = (before ?? defaults) as PresetDraft;
  if (action === "Save as a preset") return saveConfigSnapshot(ctx, prefs, draft, label);
  const after = await editTargetFeatures(ctx, label, draft);
  if (!after) return undefined;
  const diff = presetDiff(draft, after);
  if (!diff.length) return undefined;
  return saveTargetConfig(ctx, prefs, target, label, after, `Save config for ${label}`, [
    ...diff,
    ...inactiveSettingNotes({ preset: after.base, ...after.overrides }, PRESET_OVERRIDE_KEYS),
  ]);
}

async function presetActions(
  ctx: any,
  prefs: NativePreferences,
  presets: ReadonlyMap<string, CustomPresetDefinition>,
  name: string,
  activeSessionPins?: ReadonlyMap<string, string> | Iterable<string>,
): Promise<PresetManagerResult | undefined> {
  const definition = presets.get(name)!;
  const references = presetReferences(prefs, name, activeSessionPins);
  const usedBy = references.length ? ` (used by ${references.join(", ")})` : "";
  const actions: { label: string; run: () => Promise<PresetManagerResult | undefined> }[] = [
    { label: "Use for this session", run: async () => ({ kind: "session", name }) },
    {
      label: "Rename",
      run: async () => {
        if (references.some((r) => r.includes("active session"))) {
          notifyUI(
            ctx,
            `Preset ${name} has active session pins. Run /freehand preset auto or re-select in pinned sessions before renaming.`,
            "warning",
          );
          return undefined;
        }
        const next = await askPresetName(
          ctx,
          `New name for ${name}`,
          uniqueName(`${name}-2`, presets.keys()),
          presets.keys(),
        );
        if (!next) return undefined;
        return buildPresetRename(prefs, presets, name, next, references);
      },
    },
    {
      label: "Delete",
      run: async () => {
        const built = buildPresetDelete(prefs, presets, name, references);
        if ("blocked" in built) {
          notifyUI(ctx, built.blocked, "warning");
          return undefined;
        }
        return built;
      },
    },
  ];
  const picked = await choose(
    ctx,
    `Freehand · Preset ${name} — based on ${definition.base}, ${plural(changeCount(definition.overrides), "change")}${usedBy}`,
    actions.map((action) => action.label),
  );
  return actions.find((action) => action.label === picked)?.run();
}
// Built-ins are read-only: inspect their practical and technical detail, or try one for this session.
async function builtinPresetActions(ctx: any, base: RulePreset): Promise<PresetManagerResult | undefined> {
  const doc = SETTING_DOCS.preset.choices[base];
  const picked = await choose(ctx, `Freehand · Built-in preset ${doc.name} (${base}, read-only)`, [
    "Inspect — practical and technical detail",
    "Try for this session",
  ]);
  if (picked === "Try for this session") return { kind: "session", name: base };
  if (picked) {
    const practical = "practical" in doc ? doc.practical : undefined;
    notifyUI(
      ctx,
      `${doc.name} (${base})\n\n${practical ?? doc.description}\n\n${doc.detail}\n\n${base === "stock" ? "Reminders: none in Full OMP." : `Reminders: ${reminderPolicyText(resolveReminderSettings({ preset: base }))}`}`,
      "info",
    );
  }
  return undefined;
}
/** Entry point for Settings › Presets and /freehand presets (RPC fallback). */
export async function managePresets(
  ctx: any,
  prefs: NativePreferences,
  activeSessionPins?: ReadonlyMap<string, string> | Iterable<string>,
): Promise<PresetManagerResult | undefined> {
  if (!uiAvailable(ctx) || typeof ctx.ui.select !== "function") return undefined;
  const parsed = parseCustomPresets(typeof prefs.customPresets === "string" ? prefs.customPresets : "");
  if ("error" in parsed) {
    notifyUI(
      ctx,
      `Your saved custom presets cannot be read: ${parsed.error} Fix the text in Advanced › Saved settings.`,
      "warning",
    );
    return undefined;
  }
  const presets: ReadonlyMap<string, CustomPresetDefinition> = parsed;
  const rows: { label: string; run: () => Promise<PresetManagerResult | undefined> }[] = [
    ...[...presets].map(([name, definition]) => ({
      label: `${name} · yours, based on ${definition.base}, ${plural(changeCount(definition.overrides), "change")}`,
      run: () => presetActions(ctx, prefs, presets, name, activeSessionPins),
    })),
    ...PRESET_SPECTRUM.map((base) => ({
      label: `${base} · built-in (read-only) — ${SETTING_DOCS.preset.choices[base].name}`,
      run: () => builtinPresetActions(ctx, base),
    })),
  ];
  const picked = await choose(
    ctx,
    `Freehand · Presets — ${presets.size ? `${plural(presets.size, "preset")} of yours` : "none of yours yet"}`,
    rows.map((row) => row.label),
  );
  return rows.find((row) => row.label === picked)?.run();
}
