// Pure row builders: target, preset, diagnostic, session-command, and advanced lists.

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
  targetShadowingNotes,
  validConfigTarget,
} from "../settings.ts";
import type {
  NativePreferences,
  PresetPreferences,
  SettingsSnapshot,
  ConfigTarget,
  TargetConfig,
} from "../settings.ts";
import { SETTING_DOCS } from "../setting-docs.ts";
import { visibleTextWidth } from "../config-editor.ts";
import { FREEHAND_SESSION_ACTIONS, inactiveSettingNotes, presetDiff, presetValueLabel } from "../ui.ts";
import type { FreehandSessionCommand } from "../ui.ts";
import type { SwRow, SwRowKind, SwBuiltin, WorkspaceActionOptions } from "./workspace-types.ts";
import { swKindWords, swManagerDocs, swSessionScope, swPresetHint } from "./workspace-types.ts";
import { plural, safeText, singleLineText } from "../format.ts";

export function swMultiline(text: unknown): string[] {
  const raw = String(text ?? "").replace(/\r\n?/g, "\n");
  return raw.split("\n").map((line) => safeText(line, 2000).replace(/\t/g, "  "));
}

export function swCycle(index: number, delta: number, size: number): number {
  return size > 0 ? (index + delta + size) % size : 0;
}

export function swRow(
  label: string,
  badge: string,
  detailTitle: string,
  detailLines: string[],
  kind: SwRowKind,
  search = "",
): SwRow {
  return { label, badge, searchText: `${label} ${badge} ${search}`.toLowerCase(), detailTitle, detailLines, kind };
}
export function swListContentWidth(rows: readonly SwRow[]): number {
  let width = 0;
  for (const row of rows) {
    const badgeWidth = row.badge ? 1 + visibleTextWidth(row.badge) : 0;
    width = Math.max(width, 2 + visibleTextWidth(row.label) + badgeWidth);
  }
  return width;
}

export function swReadOnlyReason(snapshot: SettingsSnapshot): string | undefined {
  if (snapshot.status !== "native") {
    const detail = snapshot.reason ? singleLineText(snapshot.reason, 220) : `settings status is ${snapshot.status}`;
    return `Saved edits disabled (${detail}). Session-only controls remain available.`;
  }
  const ignored = swManagerDocs.filter((key) => snapshot.ignored.includes(key));
  if (ignored.length) {
    return `Saved edits blocked while invalid/ignored documents exist (${ignored.join(", ")}). Fix them explicitly in Advanced settings or native plugin CLI.`;
  }
  return undefined;
}

export function swEffectiveSourceLine(options: WorkspaceActionOptions): string {
  const active = options.active;
  const rule = active.rule ? ` (${singleLineText(active.rule, 80)})` : "";
  const pin = options.sessionPin ? ` · session pin: ${singleLineText(options.sessionPin, 64)}` : "";
  return `${singleLineText(active.preset, 64)} via ${singleLineText(active.source, 48)}${rule}${pin}`;
}

export function swLiveBanner(options: WorkspaceActionOptions): string | undefined {
  const parts: string[] = [];
  if (options.liveAgents !== null) parts.push(`agents=${singleLineText(options.liveAgents, 80)}`);
  if (options.liveModels !== null) parts.push(`models=${singleLineText(options.liveModels, 80)}`);
  if (!parts.length) return undefined;
  return `! Live process override (survives reload): ${parts.join(" · ")} — reset in 4 Advanced`;
}

export function swSelectedLine(prefs: NativePreferences, target: ConfigTarget): string {
  const preset = singleLineText(describeTargetPreset(prefs, getTargetConfig(prefs, target)), 48);
  return `Selected: ${swKindWords[target.kind]} ${singleLineText(target.id, 120)}  [${preset}]`;
}

export function swTargetDetailLines(
  prefs: NativePreferences,
  target: ConfigTarget,
  config: TargetConfig | undefined,
  unlisted: boolean,
  roleModels: Readonly<Record<string, string>> | undefined,
): string[] {
  const lines: string[] = [];
  if (config === undefined) {
    lines.push(
      "Status: no exact config. Models and Agents rules apply; when none assigns a preset, this target runs stock OMP untouched.",
    );
  } else if (config === "stock") {
    lines.push("Status: exact config saved — Full OMP (stock).");
    lines.push("Freehand stays out completely for this target: no hooks, prompt edits, or tool overrides.");
  } else {
    const n = Object.keys(config.overrides).length;
    lines.push(`Status: exact config saved — based on ${config.base} (${plural(n, "override")}).`);
    if (n === 0)
      lines.push(
        "Note: with 0 overrides this exact config still shadows routing rules. In 3 Config, press X to remove it and return to routing instead.",
      );
    else lines.push(...presetDiff({ base: config.base, overrides: {} }, config, false));
    const inactive = inactiveSettingNotes({ preset: config.base, ...config.overrides }, PRESET_OVERRIDE_KEYS);
    if (inactive.length) lines.push("", ...inactive);
  }
  if (unlisted) lines.push("", "Note: saved but not in the current host inventory (kept so it is never lost).");
  if (target.kind === "role" && target.id === "default") {
    lines.push(
      "",
      "Default is OMP's default model role; this badge is its saved Freehand preset. It applies to the main agent whatever model that agent runs.",
    );
  }
  const shadow = targetShadowingNotes(prefs, target, roleModels);
  if (shadow.length) lines.push("", ...shadow);
  lines.push(
    "",
    "Precedence: Model > Role > Models rules > Agents rules > stock OMP. A model config beats a role config; they never merge.",
    "Enter selects this target and opens 2 Presets. Choose a preset or edit the current config.",
  );
  return lines;
}

export function swBuildModelRows(options: WorkspaceActionOptions, currentModel: string | null): SwRow[] {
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
    const preset = singleLineText(describeTargetPreset(prefs, config), 48);
    const safeId = singleLineText(id, 120);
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
    const safeBare = bare.map((id) => singleLineText(id, 80));
    rows.push(
      swRow(
        `⚠ ${plural(bare.length, "model ID")} not in provider/id form`,
        "[see 4 Advanced]",
        "Host inventory warning · model IDs without provider/id",
        [
          `The host reported ${plural(bare.length, "model ID")} that are not in provider/id form:`,
          ...safeBare.map((id) => `  • ${id}`),
          "",
          "Exact model configs need provider/id so Freehand never fabricates a provider or matches the wrong backend.",
          "To match them anyway, add a glob rule in 4 Advanced › Edit raw plugin settings & glob rules (models setting).",
        ],
        { type: "target-warning" },
        safeBare.join(" "),
      ),
    );
  }
  return rows;
}

export function swBuildRoleRows(options: WorkspaceActionOptions): SwRow[] {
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
    const preset = singleLineText(describeTargetPreset(prefs, config), 48);
    const safeId = singleLineText(id, 80);
    const bound = roleModels?.[id];
    return swRow(
      safeId,
      [`[${preset}]`, ...extras.map((tag) => `[${tag}]`)].join(" "),
      `Role · ${safeId}`,
      [
        bound ? `Bound OMP model: ${singleLineText(bound, 120)}` : "Bound OMP model: not reported by the host.",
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
  contextReminderRepeat: true,
  contextAccess: true,
  transcriptScope: true,
  editTiming: true,
  contextEditing: true,
};
const swUserOnlyAdvancedLine =
  "4 Advanced · On demand: meter details, transcript editor/range/rollback, image staging. Completion check requires separate approval.";

export function swPresetSummaryLines(base: string, overrides: NativePreferences): string[] {
  const prefs: PresetPreferences = { preset: base, ...overrides };
  const reminders = resolveReminderSettings(prefs);
  const paused = effectiveSettingValue(prefs, "contextEditing") === "paused";
  const progressPart =
    reminders.progressUpdates === "on"
      ? `Progress updates: On — ${reminders.progressSilentTurns} silent responses OR ${reminders.progressSilentSeconds}s silent (cap ${reminders.progressMaxReminders} per silence streak)`
      : "Progress updates: Off";
  const contextMode = reminders.contextReminders;
  const contextPart =
    contextMode === "periodic"
      ? `Context reminders: Periodic — every ${reminders.contextReminderInterval} completed tool rounds`
      : contextMode === "adaptive" && reminders.contextReminderRepeat > 0
        ? `Context reminders: Adaptive — repeats every ${reminders.contextReminderRepeat} completed tool rounds while cleanup is available`
        : `Context reminders: ${presetValueLabel("contextReminders", contextMode)}`;
  const suppression = paused && contextMode !== "off" ? " (suppressed while context edits are paused)" : "";
  const access = String(effectiveSettingValue(prefs, "contextAccess"));
  const scopePart =
    access === "tool"
      ? "no transcript file"
      : `transcript scope ${presetValueLabel("transcriptScope", effectiveSettingValue(prefs, "transcriptScope"))}`;
  const lines = [
    `${progressPart}. ${contextPart}${suppression}.`,
    `Model can edit context: ${presetValueLabel("contextAccess", effectiveSettingValue(prefs, "contextAccess"))} (${scopePart}); timing ${presetValueLabel("editTiming", effectiveSettingValue(prefs, "editTiming"))}; context edits ${presetValueLabel("contextEditing", effectiveSettingValue(prefs, "contextEditing"))}${paused ? " — saved edits held, original history sent" : ""}.`,
  ];
  if (effectiveSettingValue(prefs, "toolProfile") === "hybrid") {
    lines.push(
      `Hybrid profile memory tools: ${presetValueLabel("memoryMode", effectiveSettingValue(prefs, "memoryMode"))} — Native keeps only the memory tools OMP has enabled (no guarantee any are enabled); Lean removes them, so Hybrid vs Basic Tools differs only where OMP memory tools are enabled.`,
    );
  }
  return lines;
}

export function swBuiltinDetailLines(base: SwBuiltin): string[] {
  const doc = SETTING_DOCS.preset.choices[base];
  const lines: string[] = [...swMultiline(doc.practical), "", ...swMultiline(doc.detail)];
  if (base === "stock") {
    lines.push(
      "",
      "Policy: Full OMP (stock) bypass — no progress or context reminders, no model context edits, and Freehand stays out completely.",
    );
    return lines;
  }
  lines.push("", ...swPresetSummaryLines(base, {}), "", swUserOnlyAdvancedLine, "", "Effective feature values:");
  const sample: PresetPreferences = { preset: base };
  for (const key of PRESET_OVERRIDE_KEYS) {
    if (swSummaryKeys[key]) continue;
    lines.push(`  • ${SETTING_DOCS[key].label}: ${presetValueLabel(key, effectiveSettingValue(sample, key))}`);
  }
  return lines;
}

export function swBuildPresetRows(options: WorkspaceActionOptions): SwRow[] {
  const prefs = options.snapshot.preferences;
  const rows: SwRow[] = [
    swRow(
      "Edit current config",
      "",
      "Keep the current config",
      [
        "Enter opens 3 Config without loading a preset. With a saved exact config, start from it; with no exact config, Models/Agents rules apply (then stock OMP) and the rows are a new-draft seed based on Native until you save.",
      ],
      { type: "preset-keep-current" },
    ),
  ];
  const parsed = parseCustomPresets(prefs.customPresets ?? "");
  if ("error" in parsed) {
    rows.push(
      swRow(
        "⚠ Saved customPresets document is invalid",
        "[blocked]",
        "Invalid customPresets document",
        [
          singleLineText(parsed.error, 260),
          "",
          "Preset changes are blocked until customPresets is repaired in 4 Advanced › Edit raw plugin settings, or with the native plugin CLI.",
        ],
        { type: "preset-invalid" },
      ),
    );
  } else {
    for (const [name, definition] of parsed) {
      const safeName = singleLineText(name, 80);
      const count = Object.keys(definition.overrides).length;
      const refs = presetReferences(prefs, name, options.activeSessionPins);
      const pinned = refs.some((ref) => ref.includes("active session"));
      rows.push(
        swRow(
          safeName,
          `[yours] [${definition.base}${count ? `+${count}` : ""}]`,
          `Preset · ${safeName} (yours)`,
          [
            `Saved preset · based on ${definition.base} (${plural(count, "override")}).`,
            "",
            ...(count
              ? presetDiff({ base: definition.base, overrides: {} }, definition, false)
              : [`All features match ${definition.base}.`]),
            "",
            ...swPresetSummaryLines(definition.base, definition.overrides),
            swUserOnlyAdvancedLine,
            "",
            refs.length
              ? `Referenced by: ${refs.map((ref) => singleLineText(ref, 120)).join("; ")}`
              : "Referenced by: none (safe to delete).",
            ...(pinned
              ? [
                  "Active session pin: rename and delete stay blocked until /freehand preset auto runs in pinned sessions.",
                ]
              : []),
            "",
            swPresetHint,
            "Actions: r rename · d/x delete",
          ],
          { type: "preset-custom", name, config: { base: definition.base, overrides: { ...definition.overrides } } },
          singleLineText(definition.base, 32),
        ),
      );
    }
  }

  for (const base of PRESET_SPECTRUM) {
    const doc = SETTING_DOCS.preset.choices[base];
    const label = `${singleLineText(doc.name, 80)} (${base})`;
    const config: TargetConfig = base === "stock" ? "stock" : { base, overrides: {} };
    rows.push(
      swRow(
        label,
        "[built-in]",
        `Built-in preset · ${label}`,
        [...swBuiltinDetailLines(base), "", swPresetHint],
        { type: "preset-builtin", name: singleLineText(doc.name, 80), config },
        singleLineText(doc.description, 160),
      ),
    );
  }
  return rows;
}

export function swSessionBadge(options: WorkspaceActionOptions, name: string): string {
  if (name === "auto") return options.sessionPin ? "[session]" : "[active]";
  return options.sessionPin === name ? "[pinned]" : "[session]";
}

export function swDiagnosticLines(options: WorkspaceActionOptions): string[] {
  const { snapshot } = options;
  const byModel = new Map<string, string[]>();
  for (const [role, model] of Object.entries(options.inventory.roleModels ?? {})) {
    byModel.set(model, [...(byModel.get(model) ?? []), role]);
  }
  const shared = [...byModel].filter(([, roles]) => roles.length > 1);
  return [
    `Settings status: ${snapshot.status}${snapshot.transport ? ` (${snapshot.transport})` : ""}`,
    ...(snapshot.reason ? [`Reason: ${singleLineText(snapshot.reason, 220)}`] : []),
    snapshot.ignored.length
      ? `Ignored documents: ${snapshot.ignored.map((key) => singleLineText(key, 64)).join(", ")}`
      : "Ignored documents: none",
    "",
    "Shared role models (roles bound to the same OMP model):",
    ...(shared.length
      ? shared.map(
          ([model, roles]) =>
            `  • ${singleLineText(model, 120)} → ${roles.map((role) => singleLineText(role, 48)).join(", ")}`,
        )
      : ["  none"]),
    "",
    ...(options.diagnostics?.length
      ? ["Routing diagnostics:", ...options.diagnostics.map((line) => `  • ${singleLineText(line, 220)}`)]
      : ["Routing diagnostics: no warnings."]),
    "",
    "Precedence: Session override > Model config > Role config > Models rules > Agents rules > stock OMP.",
    "Model always beats Role (they do not merge). A target nothing assigns runs stock OMP untouched.",
  ];
}

export function swSessionCommandLines(command: FreehandSessionCommand): string[] {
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
  }
}

export function swBuildAdvancedRows(options: WorkspaceActionOptions, configCount: number): SwRow[] {
  const prefs = options.snapshot.preferences;
  const liveBanner = swLiveBanner(options);
  const readOnly = swReadOnlyReason(options.snapshot);
  const rows: SwRow[] = [];

  rows.push(
    swRow(
      "This session · Inspect active explanation",
      `[${singleLineText(options.active.preset, 24)}]`,
      "This session · Configuration explanation",
      [
        `Active source: ${swEffectiveSourceLine(options)}`,
        ...(liveBanner ? [liveBanner] : []),
        "",
        ...swMultiline(options.explain),
      ],
      { type: "advanced-explain" },
    ),
  );

  if (options.liveAgents !== null) {
    rows.push(
      swRow(
        "This session · Reset live /freehand agents override",
        "[live]",
        "Reset live /freehand agents override",
        [
          `Current process-wide override: ${singleLineText(options.liveAgents, 180)}`,
          "",
          "Live /freehand agents overrides affect all sessions in this OMP process and survive /freehand settings reload.",
          "Resetting returns every session in this process to saved agent routing on its next prompt.",
        ],
        { type: "advanced-reset-rules", rule: "agents" },
      ),
    );
  }

  if (options.liveModels !== null) {
    rows.push(
      swRow(
        "This session · Reset live /freehand models override",
        "[live]",
        "Reset live /freehand models override",
        [
          `Current process-wide override: ${singleLineText(options.liveModels, 180)}`,
          "",
          "Live /freehand models overrides affect all sessions in this OMP process and survive /freehand settings reload.",
          "Resetting returns every session in this process to saved model routing on its next prompt.",
        ],
        { type: "advanced-reset-rules", rule: "models" },
      ),
    );
  }

  rows.push(
    swRow(
      "This session · Preset: auto (follow configs & rules)",
      swSessionBadge(options, "auto"),
      "This session · Preset: auto",
      [
        "Return this session to automatic routing: exact model and role configs, then Models and Agents rules; stock OMP when none assigns a preset.",
        "Clears any /freehand preset session pin for this session only.",
        "",
        swSessionScope,
      ],
      { type: "advanced-session-preset", name: "auto" },
      "auto follow configs rules",
    ),
  );

  for (const base of PRESET_SPECTRUM) {
    const doc = SETTING_DOCS.preset.choices[base];
    const label = singleLineText(doc.name, 80);
    rows.push(
      swRow(
        `This session · Preset: ${label} (${base})`,
        swSessionBadge(options, base),
        `This session · Preset ${base}`,
        [`Apply ${label} (${base}) to this session only.`, singleLineText(doc.description, 240), "", swSessionScope],
        { type: "advanced-session-preset", name: base },
        base,
      ),
    );
  }

  const parsed = parseCustomPresets(prefs.customPresets ?? "");
  if (!("error" in parsed)) {
    for (const [name, definition] of parsed) {
      const safeName = singleLineText(name, 80);
      rows.push(
        swRow(
          `This session · Preset: ${safeName}`,
          swSessionBadge(options, name),
          `This session · Preset ${safeName}`,
          [
            `Apply saved preset "${safeName}" to this session only.`,
            `Based on ${definition.base} (${plural(Object.keys(definition.overrides).length, "override")}).`,
            ...presetDiff({ base: definition.base, overrides: {} }, definition, false),
            "",
            swSessionScope,
          ],
          { type: "advanced-session-preset", name },
          safeName,
        ),
      );
    }
  }

  for (const action of FREEHAND_SESSION_ACTIONS) {
    rows.push(
      swRow(
        `This session · ${action.label}`,
        "[session]",
        `This session · ${action.label}`,
        swSessionCommandLines(action.command),
        { type: "advanced-session-command", command: action.command },
        `${action.label} ${action.command}`,
      ),
    );
  }

  rows.push(
    swRow(
      "Diagnostics · Routing, roles & settings health",
      `[${options.snapshot.status}]`,
      "Diagnostics · Routing, roles & settings health",
      swDiagnosticLines(options),
      { type: "advanced-diagnostics" },
    ),
  );

  rows.push(
    swRow(
      "Advanced · Edit raw plugin settings & glob rules",
      options.snapshot.status === "native" ? "[native]" : "[unavailable]",
      "Advanced · Raw plugin settings & glob rules",
      [
        "Opens the native plugin settings editor for every saved setting: glob routing rules and repairing invalid documents.",
        ...(readOnly ? ["", `Unavailable now: ${readOnly}`] : []),
      ],
      { type: "advanced-edit" },
    ),
  );

  rows.push(
    swRow(
      "Advanced · Reload saved plugin settings",
      "[reload]",
      "Advanced · Reload saved settings",
      [
        "Re-reads saved OMP plugin preferences and applies them to this session.",
        "Live /freehand agents and /freehand models overrides survive reload until reset in 4 Advanced (This session).",
      ],
      { type: "advanced-reload" },
    ),
  );

  rows.push(
    swRow(
      "Advanced · Reset all model & role configs",
      "[destructive]",
      "Advanced · Reset all model & role configs",
      [
        `Removes all ${plural(configCount, "exact config")} for models and roles, so every target falls back to Models and Agents rules, or stock OMP when none assigns a preset.`,
        "Saved presets, saved settings, and the current session are not changed.",
        ...(readOnly ? ["", `Unavailable now: ${readOnly}`] : []),
      ],
      { type: "advanced-reset-all" },
    ),
  );

  return rows;
}
