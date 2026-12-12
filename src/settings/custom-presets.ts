// User-defined named presets: parsing, serialization, and reference rewriting.
import {
  ACTIVE_PRESET_BASES,
  LEGACY_PRESET_MIGRATIONS,
  RULE_PRESETS,
  SETTINGS_SCHEMA,
  isLegacyPreset,
  migratedPresetName,
} from "./schema.ts";
import type { NativePreferences, NativeSettingKey, NativeSettingValue, PresetBase, RulePreset } from "./schema.ts";
import { defineOwnPreset, formatAgentScope, parseAgentScope } from "./agent-scope.ts";
import { parseModelRules } from "./model-rules.ts";
import { nativeSettingValueValid } from "./validate.ts";
import { pluralWord } from "../format.ts";
export type CustomPresetDefinition = { base: RulePreset; overrides: NativePreferences };
export type CustomPresetMap = ReadonlyMap<string, CustomPresetDefinition>;
const CUSTOM_PRESET_NAME = /^(?=.*[a-z0-9])[a-z0-9_-]{1,64}$/;
const RESERVED_CUSTOM_PRESET_NAMES = [...RULE_PRESETS, ...Object.keys(LEGACY_PRESET_MIGRATIONS), "inherit", "auto"];
const CUSTOM_PRESET_FORBIDDEN_KEYS = new Set([
  "preset",
  "agents",
  "models",
  "custompresets",
  "myconfig",
  "targetconfigs",
  "discovery",
]);
export function parseCustomPresets(text: unknown): Map<string, CustomPresetDefinition> | { error: string } {
  if (typeof text !== "string") return { error: "Use semicolon-separated name=base+setting:value custom presets." };
  const presets = new Map<string, CustomPresetDefinition>();
  for (const rawEntry of text.split(";")) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const equals = entry.indexOf("=");
    if (equals < 1 || entry.indexOf("=", equals + 1) !== -1)
      return { error: `Invalid custom preset "${entry}"; use name=base+setting:value.` };
    const name = entry.slice(0, equals).trim().toLowerCase();
    if (!CUSTOM_PRESET_NAME.test(name))
      return {
        error: `Invalid custom preset name "${name}"; use 1-64 lowercase letters, digits, _ or - with at least one letter or digit.`,
      };
    if (RESERVED_CUSTOM_PRESET_NAMES.includes(name)) return { error: `Custom preset name "${name}" is reserved.` };
    if (presets.has(name)) return { error: `Custom preset "${name}" is defined more than once.` };
    const pieces = entry
      .slice(equals + 1)
      .split("+")
      .map((part) => part.trim());
    if (!pieces.length || pieces.some((part) => !part))
      return { error: `Invalid custom preset "${name}"; use a built-in base followed by setting:value overrides.` };
    let base = pieces.shift()!.toLowerCase();
    const migration = isLegacyPreset(base) ? LEGACY_PRESET_MIGRATIONS[base] : undefined;
    if (migration) base = migration.base;
    if (!(ACTIVE_PRESET_BASES as readonly string[]).includes(base))
      return {
        error: `Invalid base preset "${base}" for ${name}; use an active built-in preset (${ACTIVE_PRESET_BASES.join(", ")}). Custom presets cannot be nested.`,
      };
    const overrides: NativePreferences = {};
    const seen = new Set<string>();
    for (const piece of pieces) {
      const colon = piece.indexOf(":");
      if (colon < 1 || colon === piece.length - 1)
        return { error: `Invalid override "${piece}" for ${name}; use setting:value.` };
      const rawKey = piece.slice(0, colon).trim();
      if (CUSTOM_PRESET_FORBIDDEN_KEYS.has(rawKey.toLowerCase()))
        return { error: `Custom presets cannot override routing or tool-discovery setting "${rawKey}".` };
      const key = (Object.keys(SETTINGS_SCHEMA) as NativeSettingKey[]).find(
        (candidate) => candidate.toLowerCase() === rawKey.toLowerCase(),
      );
      if (!key) return { error: `Unknown custom preset setting "${rawKey}".` };
      if (seen.has(key)) return { error: `Custom preset "${name}" sets ${key} more than once.` };
      seen.add(key);
      const rawValue = piece.slice(colon + 1).trim();
      const field = SETTINGS_SCHEMA[key];
      let value: NativeSettingValue;
      if (field.type === "enum") value = rawValue.toLowerCase();
      else if (field.type === "boolean") {
        const normalized = rawValue.toLowerCase();
        if (normalized !== "true" && normalized !== "false")
          return { error: `Invalid value "${rawValue}" for custom preset setting ${key}.` };
        value = normalized === "true";
      } else if (field.type === "number") {
        if (!/^-?\d+(?:\.\d+)?$/.test(rawValue))
          return { error: `Invalid value "${rawValue}" for custom preset setting ${key}.` };
        value = Number(rawValue);
      } else value = rawValue;
      if (!nativeSettingValueValid(field, value))
        return { error: `Invalid value "${rawValue}" for custom preset setting ${key}.` };
      overrides[key] = value;
    }
    if (migration)
      for (const [key, value] of Object.entries(migration.overrides))
        if (!(key in overrides)) overrides[key as NativeSettingKey] = value;
    presets.set(name, { base: base as RulePreset, overrides });
  }
  return presets;
}
// ---- Preset manager helpers: everything the UI writes goes back through
// parseCustomPresets, so the manager can never save a definition the parser rejects.
export const PRESET_OVERRIDE_KEYS = (Object.keys(SETTINGS_SCHEMA) as NativeSettingKey[]).filter(
  (key) => !CUSTOM_PRESET_FORBIDDEN_KEYS.has(key.toLowerCase()),
);
export function customPresetNameError(name: string, existing: Iterable<string> = []): string | null {
  if (!CUSTOM_PRESET_NAME.test(name))
    return "Use 1-64 lowercase letters, digits, _ or -, with at least one letter or digit.";
  if (RESERVED_CUSTOM_PRESET_NAMES.includes(name)) return `"${name}" is a built-in name; choose another.`;
  for (const taken of existing) if (taken === name) return `A preset named "${name}" already exists.`;
  return null;
}
// A config document is one custom preset's body without its name: base+setting:value.
export function parseConfigSpec(text: unknown): CustomPresetDefinition | undefined {
  if (typeof text !== "string" || !text || text.includes(";")) return undefined;
  const parsed = parseCustomPresets(`config=${text}`);
  return "error" in parsed ? undefined : parsed.get("config");
}
export function formatConfigSpec(definition: CustomPresetDefinition): string {
  return formatCustomPresets(new Map([["config", definition]])).slice("config=".length);
}
// The starting draft for a new exact config: the global preset when it is an active built-in,
// otherwise native. Global explicit fields are not copied in, because an exact config is a
// complete definition.
export function targetDefaultDraft(prefs: NativePreferences): CustomPresetDefinition {
  const migrated = typeof prefs.preset === "string" ? migratedPresetName(prefs.preset) : undefined;
  const base =
    migrated !== undefined && (ACTIVE_PRESET_BASES as readonly unknown[]).includes(migrated)
      ? (migrated as PresetBase)
      : "native";
  return { base, overrides: {} };
}
// True when a global feature field is saved explicitly; it applies unless an exact config replaces it.
export function hasExplicitGlobalSettings(prefs: NativePreferences): boolean {
  return PRESET_OVERRIDE_KEYS.some((key) => prefs[key] !== undefined && prefs[key] !== "inherit");
}
/** Serialize presets back to the customPresets setting text, overrides in settings order. */
export function formatCustomPresets(presets: CustomPresetMap): string {
  return [...presets]
    .map(([name, { base, overrides }]) => {
      const parts = PRESET_OVERRIDE_KEYS.filter((key) => overrides[key] !== undefined).map(
        (key) => `${key}:${String(overrides[key])}`,
      );
      return [`${name}=${base}`, ...parts].join("+");
    })
    .join(";");
}
/** Where saved settings select a preset by name: default preset, agent rules and model rules. */
export function presetReferences(
  prefs: NativePreferences,
  name: string,
  activeSessionPins?: ReadonlyMap<string, string> | Iterable<string>,
): string[] {
  const out: string[] = [];
  const custom = customPresetsFromPreferences(prefs);
  if (prefs.preset === name) out.push("Default preset");
  const scope = parseAgentScope(typeof prefs.agents === "string" && prefs.agents ? prefs.agents : "main", custom);
  if (!("error" in scope))
    for (const [agent, preset] of Object.entries(scope.presets))
      if (preset === name) out.push(`Agents rule ${agent}=${name}`);
  const rules = parseModelRules(typeof prefs.models === "string" ? prefs.models : "", custom);
  if (!("error" in rules))
    for (const rule of rules) if (rule.preset === name) out.push(`Models rule ${rule.pattern}=${name}`);
  if (activeSessionPins) {
    let count = 0;
    const pins = activeSessionPins instanceof Map ? activeSessionPins.values() : activeSessionPins;
    for (const preset of pins) if (preset === name) count++;
    if (count > 0) out.push(`${count} active ${pluralWord(count, "session")} (/freehand preset)`);
  }
  return out;
}
/** Names present in the before text but absent after, by parsed diff. */
export function removedCustomPresetNames(beforeText: string | undefined, afterText: string | undefined): string[] {
  const before = parseCustomPresets(beforeText ?? "");
  const after = parseCustomPresets(afterText ?? "");
  if ("error" in before || "error" in after) return [];
  const removed: string[] = [];
  for (const name of before.keys()) if (!after.has(name)) removed.push(name);
  return removed;
}
/** Settings that must change so every reference to `from` names `to` instead. */
export function renamedPresetReferences(
  prefs: NativePreferences,
  from: string,
  to: string,
): Partial<Record<"preset" | "agents" | "models", string>> {
  const out: Partial<Record<"preset" | "agents" | "models", string>> = {};
  const custom = customPresetsFromPreferences(prefs);
  if (prefs.preset === from) out.preset = to;
  if (typeof prefs.agents === "string" && prefs.agents) {
    const scope = parseAgentScope(prefs.agents, custom);
    if (!("error" in scope) && Object.values(scope.presets).includes(from)) {
      for (const [agent, preset] of Object.entries(scope.presets))
        if (preset === from) defineOwnPreset(scope.presets, agent, to);
      out.agents = formatAgentScope(scope);
    }
  }
  if (typeof prefs.models === "string" && prefs.models) {
    const rules = parseModelRules(prefs.models, custom);
    if (!("error" in rules) && rules.some((rule) => rule.preset === from))
      out.models = rules.map((rule) => `${rule.pattern}=${rule.preset === from ? to : rule.preset}`).join(",");
  }
  return out;
}
/** The Agents setting with the main session routed to `name`; other agent rules are kept. */
export function agentsWithMainPreset(prefs: NativePreferences, name: string): string | { error: string } {
  const scope = parseAgentScope(
    typeof prefs.agents === "string" && prefs.agents ? prefs.agents : "main",
    customPresetsFromPreferences(prefs),
  );
  if ("error" in scope) return scope;
  scope.main = true;
  defineOwnPreset(scope.presets, "main", name);
  return formatAgentScope(scope);
}
export function customPresetsFromPreferences(prefs?: NativePreferences): Map<string, CustomPresetDefinition> {
  const parsed = parseCustomPresets(typeof prefs?.customPresets === "string" ? prefs.customPresets : "");
  return "error" in parsed ? new Map() : parsed;
}
