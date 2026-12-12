// Exact per-model and per-role configurations stored in the targetConfigs setting.
import { SETTING_DOCS } from "../setting-docs.ts";
import { normalizeRole } from "./model-rules.ts";
import {
  PRESET_OVERRIDE_KEYS,
  customPresetsFromPreferences,
  formatConfigSpec,
  parseConfigSpec,
} from "./custom-presets.ts";
import type { CustomPresetDefinition } from "./custom-presets.ts";
import { effectiveSettingValue } from "./resolve.ts";
import type { NativePreferences } from "./schema.ts";
import { pluralWord } from "../format.ts";
export type ConfigTarget = { kind: "model" | "role"; id: string };
export type TargetConfig = CustomPresetDefinition | "stock";
type TargetConfigs = { model: Map<string, TargetConfig>; role: Map<string, TargetConfig> };
// Role ids are stored lowercase without a leading @, so @Task and task name one target.
function normalizeConfigTarget(target: ConfigTarget): ConfigTarget {
  return target.kind === "role" ? { kind: "role", id: normalizeRole(target.id) } : target;
}
export function validConfigTarget(target: ConfigTarget): boolean {
  const { kind, id } = normalizeConfigTarget(target);
  if (kind === "role") return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id);
  return kind === "model" && id.length <= 300 && /^[^/\s\x00-\x1f]+\/[^\s\x00-\x1f]+$/.test(id);
}
// Target configs are stored by value. No links to the preset library, and no glob matching
// in this layer. Legacy "agent" entries on disk are ignored rather than rejected.
let targetConfigCache: { text: string; configs: TargetConfigs | null } | undefined;
export function parseTargetConfigs(text: unknown): TargetConfigs | null {
  if (typeof text !== "string" || text.length > 64_000) return null;
  if (targetConfigCache?.text === text) return targetConfigCache.configs;
  const read = (): TargetConfigs | null => {
    const configs: TargetConfigs = { model: new Map(), role: new Map() };
    if (!text) return configs;
    try {
      const raw = JSON.parse(text);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      for (const [kind, entries] of Object.entries(raw)) {
        if (kind === "agent") continue;
        if ((kind !== "model" && kind !== "role") || !entries || typeof entries !== "object" || Array.isArray(entries))
          return null;
        for (const [id, value] of Object.entries(entries)) {
          const target = normalizeConfigTarget({ kind, id });
          // Two keys that normalize to one role (task and @Task) are a collision, not an overwrite.
          if (!validConfigTarget(target) || configs[target.kind].has(target.id)) return null;
          const definition = value === "stock" ? "stock" : parseConfigSpec(value);
          if (!definition) return null;
          configs[target.kind].set(target.id, definition);
        }
      }
      return configs;
    } catch {
      return null;
    }
  };
  const configs = read();
  targetConfigCache = { text, configs };
  return configs;
}
export function configuredTargetIds(prefs: NativePreferences, kind: ConfigTarget["kind"]): string[] {
  return [...(parseTargetConfigs(prefs.targetConfigs ?? "")?.[kind].keys() ?? [])];
}
export function getTargetConfig(prefs: NativePreferences, target: ConfigTarget): TargetConfig | undefined {
  const key = normalizeConfigTarget(target);
  return parseTargetConfigs(prefs.targetConfigs ?? "")?.[key.kind].get(key.id);
}
// Notes for the editor: which exact configs this target shares a model or role with, and what
// takes precedence. Model > Role; the two never merge.
export function targetShadowingNotes(
  prefs: NativePreferences,
  target: ConfigTarget,
  roleModels?: Readonly<Record<string, string>>,
): string[] {
  const notes: string[] = [];
  const key = normalizeConfigTarget(target);
  const models = configuredTargetIds(prefs, "model");
  const roles = configuredTargetIds(prefs, "role");
  const bindings = Object.entries(roleModels ?? {}).map(([role, model]) => ({ role: normalizeRole(role), model }));
  const list = (names: readonly string[]) => names.map((name) => `@${name}`).join(", ");
  if (key.kind === "model") {
    const shadowed = bindings
      .filter((binding) => binding.model === key.id && roles.includes(binding.role))
      .map((binding) => binding.role);
    if (shadowed.length)
      notes.push(
        `Role ${pluralWord(shadowed.length, "config")} ${list(shadowed)} ${shadowed.length === 1 ? "is" : "are"} not used on this model: a model config outranks role configs (they do not merge).`,
      );
    else if (roles.length)
      notes.push(
        "Model configs outrank role configs: a session on this model uses this config even when a configured role also runs it (they do not merge).",
      );
  }
  if (key.kind === "role") {
    const model = bindings.find((binding) => binding.role === key.id)?.model;
    if (model !== undefined) {
      if (models.includes(model))
        notes.push(`The model config for ${model} outranks this role config on that model (they do not merge).`);
      const sharing = bindings
        .filter((binding) => binding.model === model && binding.role !== key.id)
        .map((binding) => binding.role);
      if (sharing.length && sharing.some((role) => roles.includes(role)))
        notes.push(
          `Roles ${list(sharing)} also run ${model}. Where more than one of them has a config, the first configured role matched by a session wins (they do not merge).`,
        );
      else if (sharing.length)
        notes.push(
          `Roles ${list(sharing)} also run ${model}, so this config applies to them too whenever that model runs.`,
        );
    }
  }
  if (prefs.toolProfile === "off") {
    notes.push(
      "Global toolProfile=off is active as a safety floor: non-stock presets and target configs cannot widen tools until toolProfile is changed.",
    );
  }
  return notes;
}
export function withTargetConfig(
  prefs: NativePreferences,
  target: ConfigTarget,
  definition: TargetConfig | undefined,
): string {
  const configs = parseTargetConfigs(prefs.targetConfigs ?? "");
  const key = normalizeConfigTarget(target);
  if (!validConfigTarget(key) || !configs) throw new Error("Invalid saved model or role configs");
  const updated = new Map(configs[key.kind]);
  if (definition) updated.set(key.id, definition);
  else updated.delete(key.id);
  const pack = (rows: ReadonlyMap<string, TargetConfig>) =>
    Object.fromEntries([...rows].map(([id, def]) => [id, def === "stock" ? def : formatConfigSpec(def)]));
  const text = JSON.stringify({
    model: pack(key.kind === "model" ? updated : configs.model),
    role: pack(key.kind === "role" ? updated : configs.role),
  });
  if (!parseTargetConfigs(text)) throw new Error("Invalid or oversized model and role configs");
  return text;
}
export type PresetTarget = {
  preset: string;
  source: "session" | "scope" | "model" | "agent" | "global" | "model-config" | "role-config";
  rule?: string;
};
// Exact configs outrank routing rules. A model config beats every role config; among
// roles, the first configured one in matchedRoles wins. They never merge.
export function exactConfigTarget(
  prefs: NativePreferences,
  model: string | null,
  matchedRoles?: readonly string[],
): PresetTarget | undefined {
  if (model) {
    const config = getTargetConfig(prefs, { kind: "model", id: model });
    if (config) return { preset: config === "stock" ? "stock" : config.base, source: "model-config", rule: model };
  }
  for (const role of matchedRoles ?? []) {
    if (typeof role !== "string") continue;
    const id = normalizeRole(role);
    const config = getTargetConfig(prefs, { kind: "role", id });
    if (config) return { preset: config === "stock" ? "stock" : config.base, source: "role-config", rule: id };
  }
  return undefined;
}
export function configForTarget(prefs: NativePreferences, target: PresetTarget): TargetConfig | undefined {
  if (!target.rule) return undefined;
  if (target.source === "model-config") return getTargetConfig(prefs, { kind: "model", id: target.rule });
  if (target.source === "role-config") return getTargetConfig(prefs, { kind: "role", id: target.rule });
  return undefined;
}
// Two configs are the same when every override setting resolves to the same effective value.
function effectiveFingerprint(definition: CustomPresetDefinition): string {
  const settings: NativePreferences = { ...definition.overrides, preset: definition.base };
  return JSON.stringify(PRESET_OVERRIDE_KEYS.map((key) => effectiveSettingValue(settings, key)));
}
// The name a target's config shows as: inherit, Full OMP, a saved custom preset's exact name,
// or the built-in name with the number of overrides.
export function describeTargetPreset(
  prefs: NativePreferences,
  config: TargetConfig | undefined,
  compact = false,
): string {
  if (config === undefined) return "inherit";
  if (config === "stock") return "Full OMP";
  const fingerprint = effectiveFingerprint(config);
  for (const [name, definition] of customPresetsFromPreferences(prefs))
    if (effectiveFingerprint(definition) === fingerprint) return name;
  const base = compact ? config.base : (SETTING_DOCS.preset.choices[config.base]?.name ?? config.base);
  const count = Object.keys(config.overrides).length;
  return count === 0 ? base : `${base} +${count}`;
}
