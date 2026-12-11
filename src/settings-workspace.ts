import { SETTING_DOCS } from "./setting-docs.ts";
import {
  PRESET_OVERRIDE_KEYS,
  PRESET_SPECTRUM,
  classifyModelInventory,
  configuredTargetIds,
  describeTargetPreset,
  effectiveSettingValue,
  resolveReminderSettings,
  getTargetConfig,
  parseCustomPresets,
  presetReferences,
  targetDefaultDraft,
  targetShadowingNotes,
  validConfigTarget,
} from "./settings.ts";
import type {
  ConfigTarget,
  NativePreferences,
  PresetTarget,
  RoutingInventory,
  SettingsSnapshot,
  TargetConfig,
} from "./settings.ts";
import {
  clipConfigText,
  configOverlayOptions,
  configSectionStrip,
  createConfigEditorComponent,
  createTerminalInputParser,
  followListCursor,
  padConfigText,
  settingsViewport,
  visibleTextWidth,
  wrapConfigLines,
  wrapConfigText,
} from "./config-editor.ts";
import type {
  ConfigEditorComponent,
  ConfigEditorContext,
  ConfigEditorHost,
  ConfigEditorOptions,
  ConfigEditorResult,
  ConfigEditorTheme,
} from "./config-editor.ts";
import {
  FREEHAND_SESSION_ACTIONS,
  PRESET_SECTIONS,
  buildTargetReviewLines,
  configEditorField,
  inactiveSettingNotes,
  modelIdentity,
  presetDiff,
  safeText,
  presetValueLabel,
} from "./ui.ts";
import type { FreehandSessionCommand, PresetDraft } from "./ui.ts";

export type WorkspaceTab = "targets" | "config" | "presets" | "advanced";

export type WorkspaceAction =
  | { kind: "cancel" }
  | { kind: "edit-target"; target: ConfigTarget; result: ConfigEditorResult; before?: TargetConfig; defaults?: PresetDraft }
  | { kind: "preset-action"; name: string; action: "rename" | "delete" }
  | { kind: "reset-all-targets" }
  | { kind: "reset-rules"; rule: "agents" | "models" }
  | { kind: "session-preset"; name: string }
  | { kind: "freehand-command"; command: FreehandSessionCommand }
  | { kind: "advanced" }
  | { kind: "reload" };

export type WorkspaceActionOptions = {
  snapshot: SettingsSnapshot;
  inventory: RoutingInventory;
  active: PresetTarget;
  liveAgents: string | null;
  liveModels: string | null;
  sessionPin?: string;
  activeSessionPins?: ReadonlyMap<string, string>;
  diagnostics?: readonly string[];
  explain: string;
  initialTab?: WorkspaceTab;
};

export type SettingsWorkspaceComponent = {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
};

type SwTabMeta = { id: WorkspaceTab; label: string };
type SwScope = "models" | "roles";
type SwListKey = "models" | "roles" | "presets" | "advanced";
type SwBuiltin = (typeof PRESET_SPECTRUM)[number];
type SwPreset = { name: string; config: TargetConfig };

const swTabs: readonly SwTabMeta[] = [
  { id: "targets", label: "1 Targets" },
  { id: "presets", label: "2 Presets" },
  { id: "config", label: "3 Config" },
  { id: "advanced", label: "4 Advanced" },
];
const swTabLabels = swTabs.map((tab) => tab.label);
const swPresetsTab = swTabs.findIndex((tab) => tab.id === "presets");
const swConfigTab = swTabs.findIndex((tab) => tab.id === "config");
const swKindWords: Readonly<Record<ConfigTarget["kind"], string>> = { model: "Model", role: "Role" };
const swManagerDocs = ["customPresets", "targetConfigs"] as const;
const swMinColumns = 40;
const swMinRows = 12;
const swWideColumns = 96;
const swOnboardingHint = "No configs assigned yet — OMP runs untouched until you configure a Model or Role.";
const swPresetHint = "Enter loads this preset into 3 Config for the selected target. It is a preview: nothing is saved until you save there.";
const swSessionScope = "Scope: this session only. Saved settings and other sessions stay unchanged. No new effort grant is created.";
const swBuiltinLockedNotice = "Built-in presets are permanent and cannot be renamed or deleted.";

type SwRowKind =
  | { type: "target"; target: ConfigTarget }
  | { type: "target-warning" }
  | { type: "preset-builtin"; name: string; config: TargetConfig }
  | { type: "preset-custom"; name: string; config: TargetConfig }
  | { type: "preset-invalid" }
  | { type: "preset-keep-current" }
  | { type: "advanced-explain" }
  | { type: "advanced-diagnostics" }
  | { type: "advanced-session-preset"; name: string }
  | { type: "advanced-reset-rules"; rule: "agents" | "models" }
  | { type: "advanced-session-command"; command: FreehandSessionCommand }
  | { type: "advanced-edit" }
  | { type: "advanced-reload" }
  | { type: "advanced-reset-all" };

type SwRow = {
  label: string;
  badge: string;
  searchText: string;
  detailTitle: string;
  detailLines: string[];
  kind: SwRowKind;
};

type SwConfirm = {
  title: string;
  lines: string[];
  scroll: number;
  run: Extract<WorkspaceAction, { kind: "session-preset" | "reset-rules" | "reset-all-targets" }>;
};

type SwMode =
  | { kind: "search"; query: string; index: number }
  | { kind: "detail"; title: string; lines: string[]; scroll: number }
  | { kind: "confirm"; confirm: SwConfirm };

type SwWorkspaceUi = {
  custom(
    factory: (host: ConfigEditorHost, theme: ConfigEditorTheme, keys: unknown, done: (action: WorkspaceAction) => void) => unknown,
    opts: typeof configOverlayOptions,
  ): Promise<WorkspaceAction | undefined>;
};

function swLine(text: unknown, max = 320): string {
  return safeText(text, max).replace(/[\r\n\t]+/g, " ").trim();
}

function swMultiline(text: unknown): string[] {
  const raw = String(text ?? "").replace(/\r\n?/g, "\n");
  return raw.split("\n").map((line) => safeText(line, 2000).replace(/\t/g, "  "));
}

function swCycle(index: number, delta: number, size: number): number {
  return size > 0 ? (index + delta + size) % size : 0;
}

function swPlural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function swRow(label: string, badge: string, detailTitle: string, detailLines: string[], kind: SwRowKind, search = ""): SwRow {
  return { label, badge, searchText: `${label} ${badge} ${search}`.toLowerCase(), detailTitle, detailLines, kind };
}
function swListContentWidth(rows: readonly SwRow[]): number {
  let width = 0;
  for (const row of rows) {
    const badgeWidth = row.badge ? 1 + visibleTextWidth(row.badge) : 0;
    width = Math.max(width, 2 + visibleTextWidth(row.label) + badgeWidth);
  }
  return width;
}

function swReadOnlyReason(snapshot: SettingsSnapshot): string | undefined {
  if (snapshot.status !== "native") {
    const detail = snapshot.reason ? swLine(snapshot.reason, 220) : `settings status is ${snapshot.status}`;
    return `Saved edits disabled (${detail}). Session-only controls remain available.`;
  }
  const ignored = swManagerDocs.filter((key) => snapshot.ignored.includes(key));
  if (ignored.length) {
    return `Saved edits blocked while invalid/ignored documents exist (${ignored.join(", ")}). Fix them explicitly in Advanced settings or native plugin CLI.`;
  }
  return undefined;
}

function swEffectiveSourceLine(options: WorkspaceActionOptions): string {
  const active = options.active;
  const rule = active.rule ? ` (${swLine(active.rule, 80)})` : "";
  const pin = options.sessionPin ? ` · session pin: ${swLine(options.sessionPin, 64)}` : "";
  return `${swLine(active.preset, 64)} via ${swLine(active.source, 48)}${rule}${pin}`;
}

function swLiveBanner(options: WorkspaceActionOptions): string | undefined {
  const parts: string[] = [];
  if (options.liveAgents !== null) parts.push(`agents=${swLine(options.liveAgents, 80)}`);
  if (options.liveModels !== null) parts.push(`models=${swLine(options.liveModels, 80)}`);
  if (!parts.length) return undefined;
  return `! Live process override (survives reload): ${parts.join(" · ")} — reset in 4 Advanced`;
}

function swSelectedLine(prefs: NativePreferences, target: ConfigTarget): string {
  const preset = swLine(describeTargetPreset(prefs, getTargetConfig(prefs, target)), 48);
  return `Selected: ${swKindWords[target.kind]} ${swLine(target.id, 120)}  [${preset}]`;
}

function swTargetDetailLines(
  prefs: NativePreferences,
  target: ConfigTarget,
  config: TargetConfig | undefined,
  unlisted: boolean,
  roleModels: Readonly<Record<string, string>> | undefined,
): string[] {
  const lines: string[] = [];
  if (config === undefined) {
    lines.push("Status: inherits routing. No exact config is saved for this target.");
  } else if (config === "stock") {
    lines.push("Status: exact config saved — Full OMP (stock).");
    lines.push("Freehand stays out completely for this target: no hooks, prompt edits, or tool overrides.");
  } else {
    const n = Object.keys(config.overrides).length;
    lines.push(`Status: exact config saved — based on ${config.base} (${swPlural(n, "override")}).`);
    if (n === 0) lines.push("Note: with 0 overrides this exact config still shadows routing rules. In 3 Config, press X to inherit instead.");
    else lines.push(...presetDiff({ base: config.base, overrides: {} }, config, false));
    const inactive = inactiveSettingNotes({ preset: config.base, ...config.overrides }, PRESET_OVERRIDE_KEYS);
    if (inactive.length) lines.push("", ...inactive);
  }
  if (unlisted) lines.push("", "Note: saved but not in the current host inventory (kept so it is never lost).");
  if (target.kind === "role" && target.id === "default") {
    lines.push("", "Default is OMP's default model role; this badge is its saved Freehand preset.");
  }
  const shadow = targetShadowingNotes(prefs, target, roleModels);
  if (shadow.length) lines.push("", ...shadow);
  lines.push(
    "",
    "Precedence: Model > Role > Inherit. A model config beats a role config; they never merge.",
    "Enter selects this target and opens 2 Presets. Choose a preset or edit the current config.",
  );
  return lines;
}

function swBuildModelRows(options: WorkspaceActionOptions, currentModel: string | null): SwRow[] {
  const prefs = options.snapshot.preferences;
  const { valid, bare } = classifyModelInventory(options.inventory.models ?? []);
  const discovered = new Set(valid);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | null | undefined) => {
    if (!id || seen.has(id)) return;
    if (!validConfigTarget({ kind: "model", id })) return;
    seen.add(id);
    ordered.push(id);
  };
  add(currentModel);
  for (const id of configuredTargetIds(prefs, "model")) add(id);
  for (const id of valid) add(id);

  const rows: SwRow[] = ordered.map((id) => {
    const target: ConfigTarget = { kind: "model", id };
    const config = getTargetConfig(prefs, target);
    const isCurrent = currentModel === id;
    const unlisted = !discovered.has(id) && !isCurrent;
    const extras: string[] = [];
    if (isCurrent) extras.push("current");
    if (unlisted) extras.push("unlisted");
    const preset = swLine(describeTargetPreset(prefs, config), 48);
    const safeId = swLine(id, 120);
    return swRow(
      safeId,
      [`[${preset}]`, ...extras.map((tag) => `[${tag}]`)].join(" "),
      `Model · ${safeId}`,
      swTargetDetailLines(prefs, target, config, unlisted, options.inventory.roleModels),
      { type: "target", target },
      preset,
    );
  });

  if (bare.length) {
    const safeBare = bare.map((id) => swLine(id, 80));
    rows.push(swRow(
      `⚠ ${swPlural(bare.length, "model ID")} not in provider/id form`,
      "[see 4 Advanced]",
      "Host inventory warning · model IDs without provider/id",
      [
        `The host reported ${swPlural(bare.length, "model ID")} that are not in provider/id form:`,
        ...safeBare.map((id) => `  • ${id}`),
        "",
        "Exact model configs need provider/id so Freehand never fabricates a provider or matches the wrong backend.",
        "To match them anyway, add a glob rule in 4 Advanced › Edit raw plugin settings & glob rules (models setting).",
      ],
      { type: "target-warning" },
      safeBare.join(" "),
    ));
  }
  return rows;
}

function swBuildRoleRows(options: WorkspaceActionOptions): SwRow[] {
  const prefs = options.snapshot.preferences;
  const roleModels = options.inventory.roleModels;
  const discoveredRaw = (options.inventory.roles ?? []).map((role) => String(role ?? "").trim()).filter(Boolean);
  const discovered = new Set(discoveredRaw);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (!id || seen.has(id)) return;
    if (!validConfigTarget({ kind: "role", id })) return;
    seen.add(id);
    ordered.push(id);
  };
  add("default");
  for (const id of configuredTargetIds(prefs, "role")) add(id);
  for (const id of discoveredRaw) add(id);

  return ordered.map((id) => {
    const target: ConfigTarget = { kind: "role", id };
    const config = getTargetConfig(prefs, target);
    const isDefault = id === "default";
    const unlisted = !isDefault && !discovered.has(id);
    const extras: string[] = [];
    if (unlisted) extras.push("unlisted");
    const preset = swLine(describeTargetPreset(prefs, config), 48);
    const safeId = swLine(id, 80);
    const bound = roleModels?.[id];
    return swRow(
      safeId,
      [`[${preset}]`, ...extras.map((tag) => `[${tag}]`)].join(" "),
      `Role · ${safeId}`,
      [
        bound ? `Bound OMP model: ${swLine(bound, 120)}` : "Bound OMP model: not reported by the host.",
        "",
        ...swTargetDetailLines(prefs, target, config, unlisted, roleModels),
      ],
      { type: "target", target },
      preset,
    );
  });
}

const swSummaryKeys: Record<string, true> = {
  progressUpdates: true,
  progressSilentTurns: true,
  progressSilentSeconds: true,
  progressMaxReminders: true,
  contextReminders: true,
  contextReminderInterval: true,
  contextAccess: true,
  transcriptScope: true,
  editTiming: true,
  contextEditing: true,
};
const swUserOnlyAdvancedLine = "4 Advanced · On demand: meter details, transcript editor/range/rollback, image staging. Completion check requires separate approval.";

function swPresetSummaryLines(base: string, overrides: NativePreferences): string[] {
  const prefs: NativePreferences = { preset: base, ...overrides };
  const reminders = resolveReminderSettings(prefs);
  const paused = effectiveSettingValue(prefs, "contextEditing") === "paused";
  const progressPart = reminders.progressUpdates === "on"
    ? `Progress updates: On — ${reminders.progressSilentTurns} silent responses OR ${reminders.progressSilentSeconds}s silent (cap ${reminders.progressMaxReminders} per silence streak)`
    : "Progress updates: Off";
  const contextMode = reminders.contextReminders;
  const contextPart = contextMode === "periodic"
    ? `Context reminders: Periodic — every ${reminders.contextReminderInterval} completed tool rounds`
    : `Context reminders: ${presetValueLabel("contextReminders", contextMode)}`;
  const suppression = paused && contextMode !== "off" ? " (suppressed while context edits are paused)" : "";
  const access = String(effectiveSettingValue(prefs, "contextAccess"));
  const scopePart = access === "tool"
    ? "no transcript file"
    : `transcript scope ${presetValueLabel("transcriptScope", effectiveSettingValue(prefs, "transcriptScope"))}`;
  const lines = [
    `${progressPart}. ${contextPart}${suppression}.`,
    `Model can edit context: ${presetValueLabel("contextAccess", effectiveSettingValue(prefs, "contextAccess"))} (${scopePart}); timing ${presetValueLabel("editTiming", effectiveSettingValue(prefs, "editTiming"))}; context edits ${presetValueLabel("contextEditing", effectiveSettingValue(prefs, "contextEditing"))}${paused ? " — saved edits held, original history sent" : ""}.`,
  ];
  if (effectiveSettingValue(prefs, "toolProfile") === "hybrid") {
    lines.push(`Hybrid profile memory tools: ${presetValueLabel("memoryMode", effectiveSettingValue(prefs, "memoryMode"))} — Native keeps only the memory tools OMP has enabled (no guarantee any are enabled); Lean removes them, so Hybrid vs Basic Tools differs only where OMP memory tools are enabled.`);
  }
  return lines;
}

function swBuiltinDetailLines(base: SwBuiltin): string[] {
  const doc = SETTING_DOCS.preset.choices[base];
  const lines: string[] = [
    ...swMultiline(doc.practical),
    "",
    ...swMultiline(doc.detail),
  ];
  if (base === "stock") {
    lines.push(
      "",
      "Policy: Full OMP (stock) bypass — no progress or context reminders, no model context edits, and Freehand stays out completely.",
    );
    return lines;
  }
  lines.push("", ...swPresetSummaryLines(base, {}), "", swUserOnlyAdvancedLine, "", "Effective feature values:");
  const sample: NativePreferences = { preset: base };
  for (const key of PRESET_OVERRIDE_KEYS) {
    if (swSummaryKeys[key]) continue;
    lines.push(`  • ${SETTING_DOCS[key].label}: ${presetValueLabel(key, effectiveSettingValue(sample, key))}`);
  }
  return lines;
}

function swBuildPresetRows(options: WorkspaceActionOptions): SwRow[] {
  const prefs = options.snapshot.preferences;
  const rows: SwRow[] = [swRow(
    "Edit current config", "", "Keep the current config",
    ["Enter opens 3 Config without loading a preset. Start from the selected target’s saved config or inherited defaults."],
    { type: "preset-keep-current" },
  )];
  const parsed = parseCustomPresets(prefs.customPresets ?? "");
  if ("error" in parsed) {
    rows.push(swRow(
      "⚠ Saved customPresets document is invalid",
      "[blocked]",
      "Invalid customPresets document",
      [
        swLine(parsed.error, 260),
        "",
        "Preset changes are blocked until customPresets is repaired in 4 Advanced › Edit raw plugin settings, or with the native plugin CLI.",
      ],
      { type: "preset-invalid" },
    ));
  } else {
    for (const [name, definition] of parsed) {
      const safeName = swLine(name, 80);
      const count = Object.keys(definition.overrides).length;
      const refs = presetReferences(prefs, name, options.activeSessionPins);
      const pinned = refs.some((ref) => ref.includes("active session"));
      rows.push(swRow(
        safeName,
        `[yours] [${definition.base}${count ? `+${count}` : ""}]`,
        `Preset · ${safeName} (yours)`,
        [
          `Saved preset · based on ${definition.base} (${swPlural(count, "override")}).`,
          "",
          ...(count ? presetDiff({ base: definition.base, overrides: {} }, definition, false) : [`All features match ${definition.base}.`]),
          "",
          ...swPresetSummaryLines(definition.base, definition.overrides),
          swUserOnlyAdvancedLine,
          "",
          refs.length ? `Referenced by: ${refs.map((ref) => swLine(ref, 120)).join("; ")}` : "Referenced by: none (safe to delete).",
          ...(pinned ? ["Active session pin: rename and delete stay blocked until /freehand preset auto runs in pinned sessions."] : []),
          "",
          swPresetHint,
          "Actions: r rename · d/x delete",
        ],
        { type: "preset-custom", name, config: { base: definition.base, overrides: { ...definition.overrides } } },
        swLine(definition.base, 32),
      ));
    }
  }

  for (const base of PRESET_SPECTRUM) {
    const doc = SETTING_DOCS.preset.choices[base];
    const label = `${swLine(doc.name, 80)} (${base})`;
    const config: TargetConfig = base === "stock" ? "stock" : { base, overrides: {} };
    rows.push(swRow(
      label,
      "[built-in]",
      `Built-in preset · ${label}`,
      [...swBuiltinDetailLines(base), "", swPresetHint],
      { type: "preset-builtin", name: swLine(doc.name, 80), config },
      swLine(doc.description, 160),
    ));
  }
  return rows;
}

function swSessionBadge(options: WorkspaceActionOptions, name: string): string {
  if (name === "auto") return options.sessionPin ? "[session]" : "[active]";
  return options.sessionPin === name ? "[pinned]" : "[session]";
}

function swDiagnosticLines(options: WorkspaceActionOptions): string[] {
  const { snapshot } = options;
  const byModel = new Map<string, string[]>();
  for (const [role, model] of Object.entries(options.inventory.roleModels ?? {})) {
    byModel.set(model, [...(byModel.get(model) ?? []), role]);
  }
  const shared = [...byModel].filter(([, roles]) => roles.length > 1);
  return [
    `Settings status: ${snapshot.status}${snapshot.transport ? ` (${snapshot.transport})` : ""}`,
    ...(snapshot.reason ? [`Reason: ${swLine(snapshot.reason, 220)}`] : []),
    snapshot.ignored.length
      ? `Ignored documents: ${snapshot.ignored.map((key) => swLine(key, 64)).join(", ")}`
      : "Ignored documents: none",
    "",
    "Shared role models (roles bound to the same OMP model):",
    ...(shared.length
      ? shared.map(([model, roles]) => `  • ${swLine(model, 120)} → ${roles.map((role) => swLine(role, 48)).join(", ")}`)
      : ["  none"]),
    "",
    ...(options.diagnostics?.length
      ? ["Routing diagnostics:", ...options.diagnostics.map((line) => `  • ${swLine(line, 220)}`)]
      : ["Routing diagnostics: no warnings."]),
    "",
    "Precedence: Session override > Model config > Role config > Routing rules > Inherit.",
    "Model always beats Role (they do not merge). Unassigned targets inherit routing; stock OMP stays untouched.",
  ];
}

function swSessionCommandLines(command: FreehandSessionCommand): string[] {
  switch (command) {
    case "meter details":
      return [
        "On-demand only with no model text: reads the newest recorded request and the last measured Freehand overlay when you run it.",
        "For you alone: meter details are never added to model text, the prompt, the meter line, pulses or telemetry, and nothing is collected in the background.",
        "Unknown usage stays unknown, never zero.",
        "",
        "Scope: this session only. No saved plugin setting changes.",
      ];
    case "transcript edit":
      return [
        "Opens OMP's native editor on this session's editable transcript.",
        "Committing creates one reversible Freehand overlay only; every original transcript entry stays intact.",
        "Preview before commit; confirm to apply. Cancel leaves the transcript, overlays and saved settings unchanged.",
        "",
        "Scope: this session only. No model request is sent by this action.",
      ];
    case "transcript range":
      return [
        "Summarizes an exact group range as one reversible Freehand overlay only.",
        "Preview before commit: you review the exact groups and the change; every original stays intact.",
        "Cancel changes nothing. Review transcript rollback can undo a committed overlay.",
        "",
        "Scope: this session only. No saved plugin setting changes.",
      ];
    case "transcript rollback":
      return [
        "Previews the latest transaction status and its exact inverse before anything changes.",
        "Review and confirm: rollback is never automatic for resumed or unproven edits.",
        "Cancel leaves every overlay and original unchanged.",
        "",
        "Scope: this session only. No saved plugin setting changes.",
      ];
    case "completion":
      return [
        "Default off and session-only: a check is configured with the explicit argv shown before you confirm.",
        "At most one native continuation and one recheck; it never loops, and validator output is not added to model context.",
        "Completion check state is cleared when this session is cleared, switched or shut down.",
        "",
        "Scope: this session only. No saved plugin setting changes.",
      ];
    case "image attach":
      return [
        "Only stages a user-selected path in OMP's native composer after you choose it.",
        "OMP owns file loading, attachment, validation and provider budgets; Freehand never reads the file or adds a model message.",
        "Cancel stages nothing.",
        "",
        "Scope: this session only. No saved plugin setting changes.",
      ];
  }
}

function swBuildAdvancedRows(options: WorkspaceActionOptions, configCount: number): SwRow[] {
  const prefs = options.snapshot.preferences;
  const liveBanner = swLiveBanner(options);
  const readOnly = swReadOnlyReason(options.snapshot);
  const rows: SwRow[] = [];

  rows.push(swRow(
    "This session · Inspect active explanation",
    `[${swLine(options.active.preset, 24)}]`,
    "This session · Configuration explanation",
    [`Active source: ${swEffectiveSourceLine(options)}`, ...(liveBanner ? [liveBanner] : []), "", ...swMultiline(options.explain)],
    { type: "advanced-explain" },
  ));

  if (options.liveAgents !== null) {
    rows.push(swRow(
      "This session · Reset live /freehand agents override",
      "[live]",
      "Reset live /freehand agents override",
      [
        `Current process-wide override: ${swLine(options.liveAgents, 180)}`,
        "",
        "Live /freehand agents overrides affect all sessions in this OMP process and survive /freehand settings reload.",
        "Resetting returns every session in this process to saved agent routing on its next prompt.",
      ],
      { type: "advanced-reset-rules", rule: "agents" },
    ));
  }

  if (options.liveModels !== null) {
    rows.push(swRow(
      "This session · Reset live /freehand models override",
      "[live]",
      "Reset live /freehand models override",
      [
        `Current process-wide override: ${swLine(options.liveModels, 180)}`,
        "",
        "Live /freehand models overrides affect all sessions in this OMP process and survive /freehand settings reload.",
        "Resetting returns every session in this process to saved model routing on its next prompt.",
      ],
      { type: "advanced-reset-rules", rule: "models" },
    ));
  }

  rows.push(swRow(
    "This session · Preset: auto (follow configs & rules)",
    swSessionBadge(options, "auto"),
    "This session · Preset: auto",
    [
      "Return this session to automatic routing: exact model and role configs, then routing rules, then the global default.",
      "Clears any /freehand preset session pin for this session only.",
      "",
      swSessionScope,
    ],
    { type: "advanced-session-preset", name: "auto" },
    "auto follow configs rules",
  ));

  for (const base of PRESET_SPECTRUM) {
    const doc = SETTING_DOCS.preset.choices[base];
    const label = swLine(doc.name, 80);
    rows.push(swRow(
      `This session · Preset: ${label} (${base})`,
      swSessionBadge(options, base),
      `This session · Preset ${base}`,
      [`Apply ${label} (${base}) to this session only.`, swLine(doc.description, 240), "", swSessionScope],
      { type: "advanced-session-preset", name: base },
      base,
    ));
  }

  const parsed = parseCustomPresets(prefs.customPresets ?? "");
  if (!("error" in parsed)) {
    for (const [name, definition] of parsed) {
      const safeName = swLine(name, 80);
      rows.push(swRow(
        `This session · Preset: ${safeName}`,
        swSessionBadge(options, name),
        `This session · Preset ${safeName}`,
        [
          `Apply saved preset "${safeName}" to this session only.`,
          `Based on ${definition.base} (${swPlural(Object.keys(definition.overrides).length, "override")}).`,
          ...presetDiff({ base: definition.base, overrides: {} }, definition, false),
          "",
          swSessionScope,
        ],
        { type: "advanced-session-preset", name },
        safeName,
      ));
    }
  }

  for (const action of FREEHAND_SESSION_ACTIONS) {
    rows.push(swRow(
      `This session · ${action.label}`,
      "[session]",
      `This session · ${action.label}`,
      swSessionCommandLines(action.command),
      { type: "advanced-session-command", command: action.command },
      `${action.label} ${action.command}`,
    ));
  }

  rows.push(swRow(
    "Diagnostics · Routing, roles & settings health",
    `[${options.snapshot.status}]`,
    "Diagnostics · Routing, roles & settings health",
    swDiagnosticLines(options),
    { type: "advanced-diagnostics" },
  ));

  rows.push(swRow(
    "Advanced · Edit raw plugin settings & glob rules",
    options.snapshot.status === "native" ? "[native]" : "[unavailable]",
    "Advanced · Raw plugin settings & glob rules",
    [
      "Opens the native plugin settings editor for every saved setting: glob routing rules and repairing invalid documents.",
      ...(readOnly ? ["", `Unavailable now: ${readOnly}`] : []),
    ],
    { type: "advanced-edit" },
  ));

  rows.push(swRow(
    "Advanced · Reload saved plugin settings",
    "[reload]",
    "Advanced · Reload saved settings",
    [
      "Re-reads saved OMP plugin preferences and applies them to this session.",
      "Live /freehand agents and /freehand models overrides survive reload until reset in 4 Advanced (This session).",
    ],
    { type: "advanced-reload" },
  ));

  rows.push(swRow(
    "Advanced · Reset all model & role configs",
    "[destructive]",
    "Advanced · Reset all model & role configs",
    [
      `Removes all ${swPlural(configCount, "exact config")} for models and roles, so every target inherits routing again.`,
      "Saved presets, saved settings, and the current session are not changed.",
      ...(readOnly ? ["", `Unavailable now: ${readOnly}`] : []),
    ],
    { type: "advanced-reset-all" },
  ));

  return rows;
}

export function createSettingsWorkspaceComponent(
  options: WorkspaceActionOptions,
  currentModel: string | null,
  tui: ConfigEditorHost,
  theme: ConfigEditorTheme,
  done: (action: WorkspaceAction) => void,
): SettingsWorkspaceComponent {
  const prefs = options.snapshot.preferences;
  const parseInput = createTerminalInputParser();
  const readOnlyReason = swReadOnlyReason(options.snapshot);
  const effectiveSource = swEffectiveSourceLine(options);
  const liveBanner = swLiveBanner(options);
  const configCount = configuredTargetIds(prefs, "model").length + configuredTargetIds(prefs, "role").length;
  const noConfigs = configCount === 0;
  const modelRows = swBuildModelRows(options, currentModel);
  const roleRows = swBuildRoleRows(options);
  const presetRows = swBuildPresetRows(options);
  const advancedRows = swBuildAdvancedRows(options, configCount);
  const listContentWidths = {
    models: swListContentWidth(modelRows),
    roles: swListContentWidth(roleRows),
    presets: swListContentWidth(presetRows),
    advanced: swListContentWidth(advancedRows),
  };

  let selectedTarget: ConfigTarget = { kind: "role", id: "default" };
  let tabIndex = Math.max(0, swTabs.findIndex((tab) => tab.id === (options.initialTab ?? "targets")));
  let scope: SwScope = "roles";
  const cursor: Record<SwListKey, number> = { models: 0, roles: 0, presets: 0, advanced: 0 };
  const listOffsets = { ...cursor };
  let searchOffset = 0;
  let detailScroll = 0;
  let notice: string | undefined;
  let mode: SwMode | undefined;
  let embedded: ConfigEditorComponent | undefined;
  let finished = false;
  let lastTooSmall = false;

  const finish = (action: WorkspaceAction) => {
    if (finished) return;
    finished = true;
    done(action);
  };

  const currentTab = (): WorkspaceTab => swTabs[tabIndex].id;
  const listKey = (): SwListKey => {
    const tab = currentTab();
    if (tab === "targets") return scope;
    return tab === "presets" ? "presets" : "advanced";
  };
  const currentRows = (): SwRow[] => {
    const key = listKey();
    if (key === "models") return modelRows;
    if (key === "roles") return roleRows;
    return key === "presets" ? presetRows : advancedRows;
  };
  const currentRowIndex = (): number => {
    const size = currentRows().length;
    const key = listKey();
    const idx = size ? Math.max(0, Math.min(cursor[key], size - 1)) : 0;
    cursor[key] = idx;
    return idx;
  };
  const currentRow = (): SwRow | undefined => currentRows()[currentRowIndex()];
  const moveCursor = (idx: number) => {
    cursor[listKey()] = idx;
    detailScroll = 0;
  };
  const setScope = (next: SwScope) => {
    scope = next;
    detailScroll = 0;
  };
  const listLabel = (): string => {
    if (currentTab() === "targets") return scope === "models" ? "Models" : "Roles";
    return currentTab() === "presets" ? "Presets" : "Advanced";
  };
  const searchMatches = (query: string): { rowIndex: number; row: SwRow }[] => {
    const q = query.trim().toLowerCase();
    const hits: { rowIndex: number; row: SwRow }[] = [];
    currentRows().forEach((row, rowIndex) => {
      if (!q || row.searchText.includes(q)) hits.push({ rowIndex, row });
    });
    return hits;
  };

  const mountEditor = (preset: SwPreset | undefined): ConfigEditorComponent => {
    const target = selectedTarget;
    const before = getTargetConfig(prefs, target);
    const defaults = targetDefaultDraft(prefs) as PresetDraft;
    const editorOptions: ConfigEditorOptions = {
      title: `${swKindWords[target.kind]} · ${swLine(target.id, 80)}`,
      effectiveSource,
      readOnlyReason,
      start: before,
      defaults,
      ...(preset ? { initialDraft: preset.config, initialLoadedName: preset.name } : {}),
      sections: PRESET_SECTIONS,
      field: configEditorField,
      presets: [],
      enablePresetKey: false,
      supportsInheritance: true,
      supportsSnapshot: true,
      reviewLines: (next) => buildTargetReviewLines(prefs, target, before, defaults, next, options.inventory.roleModels),
      topTabs: {
        labels: swTabLabels,
        active: swConfigTab,
        selectedBanner: swSelectedLine(prefs, target),
        activeBanner: `Active session: ${effectiveSource}`,
        ...(liveBanner ? { liveBanner } : {}),
      },
      onTabKey: (index) => setTab(index),
    };
    return createConfigEditorComponent(editorOptions, tui, theme, (result) => {
      if (result.action === "cancel") {
        setTab(swPresetsTab);
        tui.requestRender();
        return;
      }
      finish({ kind: "edit-target", target, result, before, defaults });
    });
  };

  const setTab = (next: number, preset?: SwPreset) => {
    tabIndex = next;
    mode = undefined;
    detailScroll = 0;
    embedded = next === swConfigTab ? mountEditor(preset) : undefined;
  };

  const openConfirm = (title: string, lines: string[], run: SwConfirm["run"]) => {
    mode = { kind: "confirm", confirm: { title, lines, scroll: 0, run } };
  };

  const activateRow = (row: SwRow) => {
    const kind = row.kind;
    switch (kind.type) {
      case "target":
        selectedTarget = kind.target;
        cursor.presets = 0;
        listOffsets.presets = 0;
        setTab(swPresetsTab);
        return;
      case "preset-keep-current":
        setTab(swConfigTab);
        return;
      case "target-warning":
      case "preset-invalid":
      case "advanced-explain":
      case "advanced-diagnostics":
        mode = { kind: "detail", title: row.detailTitle, lines: row.detailLines, scroll: 0 };
        return;
      case "preset-builtin":
      case "preset-custom":
        setTab(swConfigTab, { name: kind.name, config: kind.config });
        return;
      case "advanced-session-preset":
        openConfirm(
          `Review session preset · ${swLine(kind.name, 64)}`,
          [...row.detailLines, "Press Enter to apply to this session, or Esc to go back."],
          { kind: "session-preset", name: kind.name },
        );
        return;
      case "advanced-session-command":
        finish({ kind: "freehand-command", command: kind.command });
        return;
      case "advanced-reset-rules":
        openConfirm(
          `Confirm reset · /freehand ${kind.rule} reset`,
          [...row.detailLines, "Press Enter to reset this live process override, or Esc to go back."],
          { kind: "reset-rules", rule: kind.rule },
        );
        return;
      case "advanced-edit":
        if (options.snapshot.status !== "native") {
          notice = readOnlyReason ?? "Saved settings are unavailable in this OMP session.";
          return;
        }
        finish({ kind: "advanced" });
        return;
      case "advanced-reload":
        finish({ kind: "reload" });
        return;
      case "advanced-reset-all":
        if (readOnlyReason) {
          notice = readOnlyReason;
          return;
        }
        if (configCount === 0) {
          notice = "There are no model or role configs to reset.";
          return;
        }
        openConfirm(
          "Confirm reset · all model & role configs",
          [...row.detailLines, "This cannot be undone from here. Press Enter to reset every model and role config, or Esc to go back."],
          { kind: "reset-all-targets" },
        );
        return;
    }
  };

  const triggerPresetAction = (row: SwRow | undefined, action: "rename" | "delete") => {
    if (!row) return;
    const kind = row.kind;
    if (kind.type === "preset-builtin") {
      notice = swBuiltinLockedNotice;
      return;
    }
    if (kind.type === "preset-invalid") {
      notice = "Repair the invalid customPresets document in 4 Advanced first.";
      return;
    }
    if (kind.type !== "preset-custom") return;
    if (readOnlyReason) {
      notice = readOnlyReason;
      return;
    }
    const name = kind.name;
    const refs = presetReferences(prefs, name, options.activeSessionPins);
    if (action === "rename") {
      if (refs.some((ref) => ref.includes("active session"))) {
        notice = `Cannot rename ${swLine(name, 48)}: an active session pin uses it. Run /freehand preset auto in pinned sessions first.`;
        return;
      }
      finish({ kind: "preset-action", name, action: "rename" });
      return;
    }
    if (refs.length) {
      notice = `Cannot delete ${swLine(name, 48)}: still used by ${refs.map((ref) => swLine(ref, 80)).join(", ")}.`;
      return;
    }
    finish({ kind: "preset-action", name, action: "delete" });
  };

  const fit = (text: string, width: number) => clipConfigText(text, Math.max(1, width));
  const selectedBanner = (width: number) => theme.bold(theme.fg("accent", fit(swSelectedLine(prefs, selectedTarget), width)));

  const renderOverlay = (view: { title: string; lines: string[]; scroll: number }, footer: string, cols: number, rows: number): string[] => {
    const { width: viewportWidth, padding } = settingsViewport(cols);
    const W = viewportWidth - 4;
    const inner = Math.max(1, W - 2);
    const wrapped = view.lines.flatMap((line) => (line ? wrapConfigLines(line, inner) : [""]));
    const bodyHeight = rows - 5;
    const maxScroll = Math.max(0, wrapped.length - bodyHeight);
    if (view.scroll > maxScroll) view.scroll = maxScroll;
    const slice = wrapped.slice(view.scroll, view.scroll + bodyHeight);
    const pos = maxScroll > 0 ? ` (${view.scroll + 1}-${view.scroll + slice.length}/${wrapped.length})` : "";
    const out: string[] = [
      selectedBanner(W),
      theme.bold(theme.fg("accent", fit(`${view.title}${pos}`, W))),
      theme.fg("muted", "─".repeat(W)),
    ];
    for (let i = 0; i < bodyHeight; i++) {
      out.push(` ${padConfigText(fit(slice[i] ?? "", inner), inner)} `);
    }
    out.push(theme.fg("muted", "─".repeat(W)));
    out.push(theme.fg("muted", fit(footer, W)));
    return out.map((line) => `${padding}${line}`).slice(0, rows);
  };

  const renderSearch = (search: Extract<SwMode, { kind: "search" }>, cols: number, rows: number): string[] => {
    const { width: viewportWidth, padding } = settingsViewport(cols);
    const W = viewportWidth - 4;
    const matches = searchMatches(search.query);
    const head = [
      selectedBanner(W),
      theme.bold(theme.fg("accent", fit(`Search ${listLabel()}`, W))),
      fit(`Query: ${swLine(search.query, 64)}█  (${swPlural(matches.length, "match")})`, W),
      theme.fg("muted", "─".repeat(W)),
    ];
    const foot = [
      theme.fg("muted", "─".repeat(W)),
      theme.fg("muted", fit("Type or paste to filter · ↑/↓ select · Enter jump · Backspace erase · Esc cancel", W)),
    ];
    const bodyHeight = Math.max(1, rows - head.length - foot.length);
    const idx = matches.length ? Math.min(search.index, matches.length - 1) : 0;
    search.index = idx;
    searchOffset = followListCursor(searchOffset, idx, bodyHeight, matches.length);
    const body: string[] = [];
    for (let i = 0; i < bodyHeight; i++) {
      const hit = matches[searchOffset + i];
      if (!hit) {
        body.push(i === 0 && !matches.length ? theme.fg("muted", fit("No matches.", W)) : "");
        continue;
      }
      const active = searchOffset + i === idx;
      const badge = hit.row.badge ? ` ${hit.row.badge}` : "";
      const line = fit(`${active ? "▸ " : "  "}${hit.row.label}${badge}`, W);
      body.push(active ? theme.bold(theme.fg("accent", line)) : line);
    }
    return [...head, ...body, ...foot].map((line) => `${padding}${line}`).slice(0, rows);
  };

  const renderBrowse = (cols: number, rows: number): string[] => {
    const { width: viewportWidth, padding } = settingsViewport(cols);
    const W = viewportWidth - 4;
    const wide = cols >= swWideColumns;
    const tab = currentTab();
    const list = currentRows();
    const header: string[] = [
      theme.bold(theme.fg("accent", fit("Freehand · Settings", W))),
      selectedBanner(W),
      theme.fg("muted", fit(`Active session: ${effectiveSource}`, W)),
      ...(liveBanner ? [theme.fg("warning", fit(liveBanner, W))] : []),
      ...(readOnlyReason ? [theme.fg("warning", fit(`Read-only: ${readOnlyReason}`, W))] : []),
      theme.fg("accent", configSectionStrip(swTabLabels, tabIndex, W)),
      theme.fg("muted", "─".repeat(W)),
    ];
    const sub: string[] = [];
    if (tab === "targets") {
      const scopeText = scope === "roles" ? "[Roles] / Models" : "Roles / [Models]";
      sub.push(theme.fg("accent", fit(`Scope: ${scopeText}  ·  ${list.length} listed  ·  r Roles · m Models · ←/→ or Space switch`, W)));
      if (noConfigs) sub.push(theme.fg("warning", fit(swOnboardingHint, W)));
    } else if (tab === "presets") {
      sub.push(theme.fg("accent", fit("Preset preview → 3 Config for the selected target", W)));
    }
    const actions = tab === "targets"
      ? "Enter select → 2 Presets · ←/→ scope · / search · ? details"
      : tab === "presets"
        ? "Enter → 3 Config · r rename · d/x delete · / search · ? details"
        : "Enter run · ? details";
    const nav = `↑/↓ move · Tab/1-4 tabs · ${wide ? "[/] scroll · " : ""}Esc close`;
    const foot: string[] = [theme.fg("muted", "─".repeat(W))];
    if (notice) foot.push(theme.fg("warning", fit(`! ${notice}`, W)));
    const navRows = Math.max(0, rows - header.length - sub.length - foot.length - 1);
    foot.push(...wrapConfigText(`${actions} · ${nav}`, W, 2).slice(0, navRows).map((line) => theme.fg("muted", line)));
    const bodyHeight = rows - header.length - sub.length - foot.length;
    const sel = currentRowIndex();

    const renderList = (listWidth: number, cap: number): string[] => {
      if (!list.length) return [theme.fg("muted", fit("Nothing to show here. Press → for Roles or Esc to close.", listWidth))];
      const key = listKey();
      const start = followListCursor(listOffsets[key], sel, cap, list.length);
      listOffsets[key] = start;
      const out: string[] = [];
      for (let i = 0; i < cap; i++) {
        const item = list[start + i];
        if (!item) {
          out.push(" ".repeat(listWidth));
          continue;
        }
        const active = start + i === sel;
        const prefix = active ? "▸ " : "  ";
        const badge = item.badge ? ` ${item.badge}` : "";
        const budget = Math.max(4, listWidth - visibleTextWidth(prefix) - visibleTextWidth(badge));
        const line = padConfigText(`${prefix}${clipConfigText(item.label, budget)}${badge}`, listWidth);
        out.push(active ? theme.bold(theme.fg("accent", clipConfigText(line, listWidth))) : clipConfigText(line, listWidth));
      }
      return out;
    };

    const body: string[] = [];
    const row = currentRow();
    if (wide) {
      const leftWidth = Math.max(30, Math.min(Math.floor(W * 0.55), listContentWidths[listKey()]));
      const rightWidth = Math.max(16, W - leftWidth - 3);
      const left = renderList(leftWidth, bodyHeight);
      const detail = row ? [row.detailTitle, "", ...row.detailLines] : ["Select a row to inspect details."];
      const wrapped = detail.flatMap((line) => (line ? wrapConfigLines(line, rightWidth) : [""]));
      detailScroll = Math.min(detailScroll, Math.max(0, wrapped.length - bodyHeight));
      for (let i = 0; i < bodyHeight; i++) {
        const text = padConfigText(fit(wrapped[detailScroll + i] ?? "", rightWidth), rightWidth);
        const right = detailScroll + i === 0 ? theme.bold(text) : theme.fg("muted", text);
        body.push(`${left[i] ?? " ".repeat(leftWidth)} ${theme.fg("muted", "│")} ${right}`);
      }
    } else {
      const summaryRows = bodyHeight >= 3 ? 2 : 0;
      body.push(...renderList(W, Math.max(1, bodyHeight - summaryRows)));
      if (summaryRows) {
        const summary = row ? `${row.detailTitle}: ${row.detailLines.find((line) => line.trim()) ?? ""}` : "";
        body.push(theme.fg("muted", "─".repeat(W)));
        body.push(theme.fg("muted", fit(summary || "Press ? for full details.", W)));
      }
    }

    return [...header, ...sub, ...body, ...foot].map((line) => `${padding}${line}`).slice(0, rows);
  };

  if (tabIndex === swConfigTab) embedded = mountEditor(undefined);

  return {
    invalidate() {
      embedded?.invalidate();
    },
    render(width: number): string[] {
      const size = tui.size();
      const cols = Math.max(1, width || size.columns || 80);
      const rows = Math.max(1, size.rows || 24);
      lastTooSmall = cols < swMinColumns || rows < swMinRows;
      if (lastTooSmall) {
        return [
          theme.bold(theme.fg("warning", fit("Freehand settings", cols))),
          theme.fg("muted", fit(`Resize terminal to at least ${swMinColumns}x${swMinRows} (now ${cols}x${rows}).`, cols)),
          theme.fg("muted", fit("Esc to close", cols)),
        ].slice(0, rows);
      }
      if (embedded) return embedded.render(cols);
      if (mode?.kind === "detail") return renderOverlay(mode, "↑/↓/PgUp/PgDn scroll · ? or Esc back", cols, rows);
      if (mode?.kind === "confirm") return renderOverlay(mode.confirm, "↑/↓/PgUp/PgDn scroll · Enter confirm · Esc back", cols, rows);
      if (mode?.kind === "search") return renderSearch(mode, cols, rows);
      return renderBrowse(cols, rows);
    },
    handleInput(data: string): void {
      if (finished) return;
      if (embedded && !lastTooSmall) {
        embedded.handleInput(data);
        if (!finished) tui.requestRender();
        return;
      }

      const events = parseInput(data);
      for (const ev of events) {
        if (finished) break;
        if (ev.kind === "noop") continue;

        if (lastTooSmall) {
          if (ev.kind === "key" && ev.key === "escape") {
            if (mode) mode = undefined;
            else if (embedded) setTab(0);
            else finish({ kind: "cancel" });
          }
          continue;
        }
        // A tab switch earlier in this chunk mounted the editor; the rest of the chunk is dropped.
        if (embedded) break;

        const key = ev.kind === "key" ? ev.key : undefined;
        const ch = ev.kind === "char" ? ev.text : undefined;
        const lower = ch?.toLowerCase();

        if (mode?.kind === "detail") {
          if (key === "escape" || ch === "?") mode = undefined;
          else if (key === "up") mode.scroll = Math.max(0, mode.scroll - 1);
          else if (key === "down") mode.scroll += 1;
          else if (key === "pageup") mode.scroll = Math.max(0, mode.scroll - 8);
          else if (key === "pagedown") mode.scroll += 8;
          else if (key === "home") mode.scroll = 0;
          continue;
        }

        if (mode?.kind === "confirm") {
          const confirm = mode.confirm;
          if (key === "escape") mode = undefined;
          else if (key === "up") confirm.scroll = Math.max(0, confirm.scroll - 1);
          else if (key === "down") confirm.scroll += 1;
          else if (key === "pageup") confirm.scroll = Math.max(0, confirm.scroll - 8);
          else if (key === "pagedown") confirm.scroll += 8;
          else if (key === "enter") finish(confirm.run);
          continue;
        }

        if (mode?.kind === "search") {
          const matches = searchMatches(mode.query);
          if (key === "escape") {
            mode = undefined;
          } else if (key === "backspace") {
            mode = mode.query ? { kind: "search", query: Array.from(mode.query).slice(0, -1).join(""), index: 0 } : undefined;
          } else if ((key === "up" || key === "down") && matches.length > 0) {
            mode.index = swCycle(mode.index, key === "up" ? -1 : 1, matches.length);
          } else if (key === "enter") {
            const hit = matches[mode.index];
            if (hit) moveCursor(hit.rowIndex);
            mode = undefined;
          } else if (ev.kind === "char") {
            mode = { kind: "search", query: (mode.query + ev.text).slice(0, 64), index: 0 };
          } else if (ev.kind === "paste") {
            const cleaned = ev.text.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]/g, "");
            if (cleaned) mode = { kind: "search", query: (mode.query + cleaned).slice(0, 64), index: 0 };
          }
          continue;
        }

        // Browse screen: paste is ignored outside search mode.
        if (ev.kind === "paste") continue;
        notice = undefined;

        if (key === "escape") {
          finish({ kind: "cancel" });
          continue;
        }
        if (key === "tab" || key === "backtab") {
          setTab(swCycle(tabIndex, key === "tab" ? 1 : -1, swTabs.length));
          continue;
        }
        if (ch && ch >= "1" && ch <= "4") {
          setTab(Number(ch) - 1);
          continue;
        }
        if (currentTab() === "targets") {
          if (key === "left" || key === "right" || ch === " ") {
            setScope(scope === "models" ? "roles" : "models");
            continue;
          }
          if (lower === "m") {
            setScope("models");
            continue;
          }
          if (lower === "r") {
            setScope("roles");
            continue;
          }
        }

        const list = currentRows();
        if (key === "up" || key === "down") {
          if (list.length) moveCursor(swCycle(currentRowIndex(), key === "up" ? -1 : 1, list.length));
          continue;
        }
        if (key === "home") {
          moveCursor(0);
          continue;
        }
        if (key === "end") {
          moveCursor(Math.max(0, list.length - 1));
          continue;
        }
        if (key === "pageup") {
          moveCursor(Math.max(0, currentRowIndex() - 8));
          continue;
        }
        if (key === "pagedown") {
          moveCursor(Math.min(Math.max(0, list.length - 1), currentRowIndex() + 8));
          continue;
        }
        if (ch === "[") {
          detailScroll = Math.max(0, detailScroll - 3);
          continue;
        }
        if (ch === "]") {
          detailScroll += 3;
          continue;
        }
        if (ch === "?") {
          const row = currentRow();
          if (row) mode = { kind: "detail", title: row.detailTitle, lines: row.detailLines, scroll: 0 };
          continue;
        }
        if (ch === "/") {
          if (currentTab() === "targets" || currentTab() === "presets") {
            searchOffset = 0;
            mode = { kind: "search", query: "", index: 0 };
          } else notice = "Search is available on Targets and Presets.";
          continue;
        }
        if (key === "enter") {
          const row = currentRow();
          if (row) activateRow(row);
          continue;
        }
        if (currentTab() === "presets" && lower === "r") {
          triggerPresetAction(currentRow(), "rename");
          continue;
        }
        if (currentTab() === "presets" && (lower === "d" || lower === "x")) {
          triggerPresetAction(currentRow(), "delete");
          continue;
        }
      }

      if (!finished) tui.requestRender();
    },
  };
}

export async function openSettingsWorkspace(
  ctx: ConfigEditorContext & { model?: { provider?: unknown; id?: unknown } },
  options: WorkspaceActionOptions,
): Promise<WorkspaceAction | undefined> {
  if (typeof ctx?.ui?.custom !== "function") return undefined;
  return (ctx?.ui as unknown as SwWorkspaceUi).custom(
    (host: ConfigEditorHost, theme: ConfigEditorTheme, _keys: unknown, done: (action: WorkspaceAction) => void) =>
      createSettingsWorkspaceComponent(options, modelIdentity(ctx), host, theme, done),
    configOverlayOptions,
  );
}
