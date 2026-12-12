// Choosing the preset a session runs, and warning about routing that cannot take effect.
import { LEGACY_PRESET_MIGRATIONS, SETTINGS_SCHEMA, hasOwn, isLegacyPreset, migratedPresetName } from "./schema.ts";
import type { NativePreferences, NativeSettingKey, RulePreset, SettingsSnapshot } from "./schema.ts";
import { isRulePreset, knownPreset, presetBundle } from "./presets.ts";
import { agentInScope, formatAgentScope, parseAgentScope } from "./agent-scope.ts";
import type { AgentScope } from "./agent-scope.ts";
import { matchModelRule, modelPatternMatches, normalizeRole, parseModelRules } from "./model-rules.ts";
import type { ModelRule } from "./model-rules.ts";
import {
  PRESET_OVERRIDE_KEYS,
  customPresetsFromPreferences,
  hasExplicitGlobalSettings,
  parseCustomPresets,
} from "./custom-presets.ts";
import type { CustomPresetDefinition, CustomPresetMap } from "./custom-presets.ts";
import { configForTarget, configuredTargetIds, validConfigTarget } from "./targets.ts";
export type PresetTarget = {
  preset: string;
  source: "session" | "scope" | "model" | "agent" | "global" | "model-config" | "role-config";
  rule?: string;
};
// The preset a session runs: stock outside the agent scope; otherwise the first
// matching model rule, then the agent's own preset (a subagent falls back to
// all=), then the global preset. "inherit" keeps the saved profile.
export function sessionPreset(
  scope: AgentScope,
  rules: readonly ModelRule[],
  agent: { kind?: string; name?: string } | null | undefined,
  model: string | null | undefined,
  global: unknown,
  roles?: readonly string[],
): PresetTarget {
  if (!agentInScope(scope, agent)) return { preset: "stock", source: "scope" };
  const rule = matchModelRule(rules, model, roles);
  if (rule) return { preset: rule.preset, source: "model", rule: rule.pattern };
  const name = agent?.kind === "main" ? "main" : typeof agent?.name === "string" ? agent.name.trim().toLowerCase() : "";
  if (hasOwn(scope.presets, name)) return { preset: scope.presets[name], source: "agent", rule: name };
  if (agent?.kind === "sub" && hasOwn(scope.presets, "all"))
    return { preset: scope.presets.all, source: "agent", rule: "all" };
  return {
    preset: typeof global === "string" && (isRulePreset(global) || isLegacyPreset(global)) ? global : "inherit",
    source: "global",
  };
}
// A session-pinned preset name, when it still names a known preset.
export function forcedSessionPreset(forced: string | undefined, custom: CustomPresetMap): PresetTarget | undefined {
  return forced && knownPreset(forced, custom) ? { preset: forced, source: "session" } : undefined;
}
// An unassigned session with no saved feature settings runs pure stock OMP
// instead of inheriting the legacy profile.
export function stockFallbackForUnassignedGlobal(
  target: PresetTarget,
  prefs: NativePreferences,
  nativeSettingsEnabled: boolean,
): PresetTarget {
  if (
    nativeSettingsEnabled &&
    target.source === "global" &&
    target.preset === "inherit" &&
    !hasExplicitGlobalSettings(prefs)
  )
    return { preset: "stock", source: "global" };
  return target;
}
// The effective agent scope: a live process override wins, parsed saved
// settings are the fallback, then the permissive main-only default.
export function agentScopeWithLiveOverride(
  liveText: string | null | undefined,
  prefs: NativePreferences | undefined,
  custom: CustomPresetMap,
): AgentScope {
  const live = liveText ? liveText : typeof prefs?.agents === "string" ? prefs.agents : "main";
  const parsed = parseAgentScope(live, custom);
  if (!("error" in parsed)) return parsed;
  const saved = parseAgentScope(prefs?.agents ?? "main", custom);
  return "error" in saved ? { main: true, all: false, names: [], presets: {} } : saved;
}
export function modelRulesWithLiveOverride(
  liveText: string | null | undefined,
  prefs: NativePreferences | undefined,
  custom: CustomPresetMap,
): ModelRule[] {
  const parsed = parseModelRules(liveText ?? prefs?.models ?? "", custom);
  if (!("error" in parsed)) return parsed;
  const saved = parseModelRules(prefs?.models ?? "", custom);
  return "error" in saved ? [] : saved;
}
// Preset names a live process override (agents/models raw text) still
// references. Deleting or renaming a library entry must not leave a stale
// process rule that resolves to a missing preset.
export function staleLiveRuleReferences(
  names: Iterable<string>,
  custom: CustomPresetMap,
  liveAgentScope: string | null,
  liveModelRules: string | null,
): string[] {
  const wanted = new Set(names);
  if (!wanted.size) return [];
  const stale = new Set<string>();
  const scan = (text: string | null, kind: "agents" | "models") => {
    if (!text) return;
    if (kind === "agents") {
      const parsed = parseAgentScope(text, custom);
      if ("error" in parsed) return;
      for (const preset of Object.values(parsed.presets)) if (wanted.has(preset)) stale.add(preset);
    } else {
      const parsed = parseModelRules(text, custom);
      if ("error" in parsed) return;
      for (const rule of parsed) if (wanted.has(rule.preset)) stale.add(rule.preset);
    }
  };
  scan(liveAgentScope, "agents");
  scan(liveModelRules, "models");
  return [...stale];
}
// Session pins still in force: session id -> preset name, excluding auto.
export function activeSessionPresetPins(sessionPresets: ReadonlyMap<string, string>): Map<string, string> {
  const pins = new Map<string, string>();
  for (const [id, name] of sessionPresets) if (name && name !== "auto") pins.set(id, name);
  return pins;
}
// Roles bound to one model: a session applies one role config, so name the overlap.
export function sharedRoleWarnings(prefs: NativePreferences, inventory: RoutingInventory): string[] {
  const byModel = new Map<string, string[]>();
  for (const role of configuredTargetIds(prefs, "role")) {
    const model = inventory.roleModels?.[role];
    if (model) byModel.set(model, [...(byModel.get(model) ?? []), role]);
  }
  return [...byModel]
    .filter(([, roles]) => roles.length > 1)
    .map(
      ([model, roles]) =>
        `Roles ${roles.join(", ")} all use ${model}. A session applies one role config: the role matching its agent first (main: default; sub-agent: its name), then the rest in configured order. A model config still wins over every role.`,
    );
}
function presetDefinition(name: string, prefs: NativePreferences): CustomPresetDefinition | undefined {
  if (isRulePreset(name)) return { base: name, overrides: {} };
  if (isLegacyPreset(name)) {
    const migration = LEGACY_PRESET_MIGRATIONS[name];
    return { base: migration.base, overrides: { ...migration.overrides } };
  }
  const parsed = parseCustomPresets(typeof prefs.customPresets === "string" ? prefs.customPresets : "");
  return "error" in parsed ? undefined : parsed.get(name);
}
function presetPreferenceKeys(base: RulePreset, overrides: NativePreferences): Set<NativeSettingKey> {
  const specified = new Set<NativeSettingKey>();
  const bundle = presetBundle(base) ?? undefined;
  for (const key of Object.keys(bundle ?? {})) {
    const mapped =
      key === "profile"
        ? "toolProfile"
        : key === "compactionMode"
          ? "compaction"
          : key === "autoTelemetry"
            ? "telemetry"
            : key;
    if (hasOwn(SETTINGS_SCHEMA, mapped)) specified.add(mapped as NativeSettingKey);
  }
  for (const key of Object.keys(overrides)) if (hasOwn(SETTINGS_SCHEMA, key)) specified.add(key as NativeSettingKey);
  return specified;
}
// Specific routing choices take precedence over global fields they define;
// global target selection keeps the historic global-fields-over-preset order.
// An exact model or role config is a complete definition: it replaces the global
// feature fields rather than merging with them.
export function resolvedPresetPreferences(prefs: NativePreferences, target: PresetTarget): NativePreferences {
  const out: NativePreferences = { ...prefs };
  if (target.source === "model-config" || target.source === "role-config") {
    const scoped = configForTarget(prefs, target);
    if (scoped === "stock") {
      out.preset = "stock";
      return out;
    }
    if (scoped) {
      for (const key of PRESET_OVERRIDE_KEYS) delete out[key];
      out.preset = scoped.base;
      Object.assign(out, scoped.overrides);
      if (prefs.toolProfile === "off") out.toolProfile = "off";
      return out;
    }
  }
  if (target.source === "global") {
    if (target.preset !== "inherit" && (isRulePreset(target.preset) || isLegacyPreset(target.preset))) {
      out.preset = migratedPresetName(target.preset);
      if (isLegacyPreset(target.preset))
        for (const [key, value] of Object.entries(LEGACY_PRESET_MIGRATIONS[target.preset].overrides)) {
          const settingKey = key as NativeSettingKey;
          if (out[settingKey] === undefined || out[settingKey] === "inherit") out[settingKey] = value;
        }
    }
    return out;
  }
  const definition = presetDefinition(target.preset, prefs);
  if (!definition) {
    out.preset = target.preset;
    return out;
  }
  const specified = presetPreferenceKeys(definition.base, definition.overrides);
  for (const key of specified) if (!(key === "toolProfile" && prefs.toolProfile === "off")) delete out[key];
  out.preset = definition.base;
  Object.assign(out, definition.overrides);
  // An explicit global off remains an unconditional tool-profile kill switch.
  if (prefs.toolProfile === "off") out.toolProfile = "off";
  return out;
}
export type RoutingInventory = {
  agents?: readonly string[];
  models?: readonly string[];
  roles?: readonly string[];
  roleModels?: Readonly<Record<string, string>>;
};
export function routingWarnings(prefs: NativePreferences, inventory?: RoutingInventory | null): string[] {
  const warnings: string[] = [];
  const custom = customPresetsFromPreferences(prefs);
  const agentInventory = inventory?.agents;
  if (Array.isArray(agentInventory) && typeof prefs.agents === "string") {
    const parsed = parseAgentScope(prefs.agents, custom);
    if (!("error" in parsed)) {
      const known = new Set(
        agentInventory
          .filter((name): name is string => typeof name === "string")
          .map((name) => name.trim().toLowerCase()),
      );
      known.add("main");
      known.add("advisor");
      for (const name of parsed.names)
        if (!known.has(name))
          warnings.push(`Freehand agents: "${name}" is not present in the current agent inventory.`);
    }
  }
  const modelInventory = inventory?.models;
  const roleInventory = inventory?.roles ?? (inventory?.roleModels ? Object.keys(inventory.roleModels) : undefined);
  if (typeof prefs.models === "string") {
    const parsed = parseModelRules(prefs.models, custom);
    if (!("error" in parsed)) {
      if (Array.isArray(modelInventory)) {
        const models = modelInventory.filter((model): model is string => typeof model === "string");
        for (const rule of parsed) {
          if (rule.pattern.startsWith("@")) continue;
          if (!models.some((model) => modelPatternMatches(rule.pattern, model)))
            warnings.push(`Freehand models: "${rule.pattern}=${rule.preset}" matches no current model.`);
        }
      }
      // How Agents and Models combine, so neither silently cancels the other.
      if (parsed.length) {
        const scope = parseAgentScope(typeof prefs.agents === "string" && prefs.agents ? prefs.agents : "main", custom);
        if (!("error" in scope)) {
          if (!scope.all)
            warnings.push(
              `Freehand routing: Models rules apply only to agents listed in Agents (${formatAgentScope(scope)}); other subagents stay stock OMP even on a matching model. Add their names or all to Agents to route them.`,
            );
          const named = Object.entries(scope.presets);
          if (named.length)
            warnings.push(
              `Freehand routing: on a model that matches a Models rule, the rule's preset replaces the Agents preset (${named.map(([agent, preset]) => `${agent}=${preset}`).join(", ")}) for that session. Narrow the Models patterns if you want an Agents preset to remain in effect.`,
            );
        }
      }
      if (Array.isArray(roleInventory)) {
        const roles = new Set(
          roleInventory.filter((role): role is string => typeof role === "string").map(normalizeRole),
        );
        for (const rule of parsed) {
          if (!rule.pattern.startsWith("@")) continue;
          const role = normalizeRole(rule.pattern);
          if (!roles.has(role))
            warnings.push(`Freehand models: "${rule.pattern}=${rule.preset}" matches no current model role.`);
        }
      }
    }
  }
  // Model > Role > Routing: exact configs outrank Models and Agents rules, and never merge with them.
  const exactModels = configuredTargetIds(prefs, "model");
  const exactRoles = configuredTargetIds(prefs, "role");
  let hasModelRules = false;
  if (typeof prefs.models === "string") {
    const parsedModels = parseModelRules(prefs.models, custom);
    hasModelRules = !("error" in parsedModels) && parsedModels.length > 0;
  }
  if (exactModels.length > 0 && exactRoles.length > 0) {
    warnings.push(
      `Freehand routing: exact model configs (${exactModels.join(", ")}) outrank exact role configs (${exactRoles.join(", ")}) on sessions running those models (they do not merge).`,
    );
  }
  if (exactModels.length > 0 && hasModelRules) {
    warnings.push(
      `Freehand routing: exact model configs (${exactModels.join(", ")}) outrank Models rules on sessions running those models (they do not merge), so a rule for the same model has no effect there.`,
    );
  }
  if (exactRoles.length > 0 && hasModelRules) {
    warnings.push(
      `Freehand routing: exact role configs (${exactRoles.join(", ")}) outrank Models rules when those roles run (they do not merge).`,
    );
  }
  return warnings;
}
export function settingsConflictKeys(
  before: SettingsSnapshot,
  latest: SettingsSnapshot,
  touched: readonly NativeSettingKey[],
): { ok: true } | { ok: false; reason: string; keys: NativeSettingKey[] } {
  if (latest.status !== "native")
    return { ok: false, reason: "Native plugin settings became unavailable while the editor was open.", keys: [] };
  const guarded = new Set<NativeSettingKey>(touched);
  // The routing keys are one document in practice, so touching any of them checks all of them.
  const routing: NativeSettingKey[] = ["customPresets", "targetConfigs", "preset", "agents", "models"];
  if (routing.some((key) => guarded.has(key))) for (const key of routing) guarded.add(key);
  const conflicts = [...guarded].filter(
    (key) => latest.ignored.includes(key) || latest.preferences[key] !== before.preferences[key],
  );
  if (conflicts.length > 0) {
    return {
      ok: false,
      reason: `Saved settings changed externally (${conflicts.join(", ")}) while the editor was open. Re-open to avoid overwriting them.`,
      keys: conflicts,
    };
  }
  return { ok: true };
}
export function classifyModelInventory(models?: readonly string[]): { valid: string[]; bare: string[] } {
  const seen = new Set<string>();
  const valid: string[] = [],
    bare: string[] = [];
  for (const raw of models ?? []) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (validConfigTarget({ kind: "model", id })) valid.push(id);
    else bare.push(id);
  }
  return { valid, bare };
}
