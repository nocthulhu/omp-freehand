// Reading and writing OMP's native plugin settings, through its API or the verified CLI.
import { execFile } from "node:child_process";
import {
  LEGACY_PRESET_MIGRATIONS,
  PLUGIN_NAME,
  SETTINGS_SCHEMA,
  hasOwn,
  isLegacyPreset,
  migratedPresetName,
} from "./schema.ts";
import type {
  NativePreferences,
  NativeSettingField,
  NativeSettingKey,
  NativeSettingValue,
  NativeSettingWriter,
  SettingsSnapshot,
} from "./schema.ts";
import { customPresetsFromPreferences, parseCustomPresets } from "./custom-presets.ts";
import type { CustomPresetMap } from "./custom-presets.ts";
import { parseAgentScope } from "./agent-scope.ts";
import { parseModelRules } from "./model-rules.ts";
import { parseTargetConfigs } from "./targets.ts";
import { nativeSettingValueValid } from "./validate.ts";
import { parseJsonBom } from "../fs-utils.ts";
// Text settings carry their own grammar; null means valid.
function nativeTextErrorForCustom(key: NativeSettingKey, text: string, custom?: CustomPresetMap): string | null {
  if (key === "targetConfigs")
    return parseTargetConfigs(text) ? null : "Invalid model or role configs; use the configuration editor.";
  const parsed =
    key === "models"
      ? parseModelRules(text, custom)
      : key === "agents"
        ? parseAgentScope(text, custom)
        : key === "customPresets"
          ? parseCustomPresets(text)
          : null;
  return parsed && "error" in parsed ? parsed.error : null;
}
export function nativeTextError(key: NativeSettingKey, text: string, combinedPrefs?: NativePreferences): string | null {
  const custom = combinedPrefs ? customPresetsFromPreferences(combinedPrefs) : undefined;
  return nativeTextErrorForCustom(key, text, custom);
}
function validNativeValue(
  key: NativeSettingKey,
  field: NativeSettingField,
  v: unknown,
  custom?: CustomPresetMap,
): boolean {
  if (!nativeSettingValueValid(field, v)) return false;
  return field.type !== "string" || nativeTextErrorForCustom(key, v as string, custom) === null;
}
export function validateNativePreferences(value: unknown): SettingsSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return {
      status: "invalid",
      preferences: {},
      ignored: [],
      reason: "Native reader did not return a settings object.",
    };
  const source = value as Record<string, unknown>;
  const preferences: NativePreferences = {},
    ignored: string[] = [];
  let custom: CustomPresetMap | undefined;
  if (hasOwn(source, "customPresets")) {
    const raw = source.customPresets;
    if (typeof raw === "string") {
      const parsed = parseCustomPresets(raw);
      if ("error" in parsed) ignored.push("customPresets");
      else {
        preferences.customPresets = raw;
        custom = parsed;
      }
    } else ignored.push("customPresets");
  }
  for (const key of Object.keys(SETTINGS_SCHEMA) as (keyof typeof SETTINGS_SCHEMA)[]) {
    if (key === "customPresets" || !hasOwn(source, key)) continue;
    if (key === "preset" && typeof source[key] === "string" && isLegacyPreset(source[key] as string)) {
      preferences.preset = migratedPresetName(source[key] as string);
      continue;
    }
    const field = SETTINGS_SCHEMA[key],
      v = source[key];
    const ok = validNativeValue(key, field, v, custom);
    if (ok) Object.assign(preferences, { [key]: v as NativeSettingValue });
    else ignored.push(key);
  }
  if (typeof source.preset === "string" && isLegacyPreset(source.preset))
    for (const [key, value] of Object.entries(LEGACY_PRESET_MIGRATIONS[source.preset].overrides)) {
      const settingKey = key as NativeSettingKey;
      if (preferences[settingKey] === undefined || preferences[settingKey] === "inherit")
        preferences[settingKey] = value;
    }
  // Unknown keys, including grants, deliberately never enter the projection.
  return { status: "native", preferences, ignored };
}
// The executable to run for the CLI fallback, or null when this process is not
// verifiably OMP: either OMP itself, or node/bun running OMP's entry point.
// Entry paths are taken as given so tests can exercise every shape.
export function nativeOmpCommand(
  execPath: string = process.execPath,
  entryPoint?: string,
): { executable: string; leadArgs: string[] } | null {
  const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? "";
  const executableName = fileName(execPath);
  if (/^omp(?:\.exe)?$/i.test(executableName)) return { executable: execPath, leadArgs: [] };
  const entry = entryPoint ?? process.argv[1];
  if (
    entry &&
    /^(?:node|bun)(?:\.exe)?$/i.test(executableName) &&
    /^omp(?:\.(?:js|mjs|cjs|ts))?$/i.test(fileName(entry))
  )
    return { executable: execPath, leadArgs: [entry] };
  return null;
}
function verifiedNativeOmpCommand(): { executable: string; leadArgs: string[] } {
  const native = nativeOmpCommand();
  if (native) return native;
  if (process.env.OMP_FREEHAND_NATIVE_CLI === "1") return { executable: "omp", leadArgs: [] };
  throw new Error("No verified native executable");
}
async function readThroughNativeCli(cwd: string): Promise<unknown> {
  // Only a known native executable by default. PATH fallback requires explicit
  // operator opt-in. Never invoke a shell, write settings, or launch inference.
  const { executable, leadArgs } = verifiedNativeOmpCommand();
  // Do not accidentally read another profile when a CLI --profile is present.
  if (process.argv.some((a) => a === "--profile" || a.startsWith("--profile=")))
    throw new Error("Explicit profile scope cannot be guaranteed");
  const pending = Promise.withResolvers<string>();
  execFile(
    executable,
    [...leadArgs, "plugin", "config", "list", PLUGIN_NAME, "--json"],
    { cwd, timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true, encoding: "utf8", shell: false },
    (error, stdout) => (error ? pending.reject(error) : pending.resolve(stdout)),
  );
  const raw = await pending.promise;
  const parsed = parseJsonBom<{
    settings?: unknown;
    schema?: { preset?: { type?: unknown }; telemetry?: { type?: unknown } } | null;
  } | null>(raw);
  if (
    !parsed ||
    typeof parsed.settings !== "object" ||
    Array.isArray(parsed.settings) ||
    parsed.schema?.preset?.type !== "enum" ||
    parsed.schema?.telemetry?.type !== "enum"
  )
    throw new Error("Native CLI response schema mismatch");
  return parsed.settings;
}
async function writeThroughNativeCli(cwd: string, key: NativeSettingKey, value: NativeSettingValue): Promise<void> {
  // Same verified-executable and profile-scope rules as the read fallback.
  const { executable, leadArgs } = verifiedNativeOmpCommand();
  if (process.argv.some((a) => a === "--profile" || a.startsWith("--profile=")))
    throw new Error("Explicit profile scope cannot be guaranteed");
  const pending = Promise.withResolvers<void>();
  execFile(
    executable,
    [...leadArgs, "plugin", "config", "set", PLUGIN_NAME, key, String(value)],
    { cwd, timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true, encoding: "utf8", shell: false },
    (error) => (error ? pending.reject(error) : pending.resolve()),
  );
  await pending.promise;
}
// OMP's plugin settings API (extensibility/plugins), supplied by the plugin entry
// through static imports that OMP maps to its live modules.
export type PluginSettingsApi = {
  getPluginSettings?: (name: string, cwd: string) => Promise<unknown>;
  PluginManager?: new (cwd: string) => {
    setPluginSetting(name: string, key: string, value: unknown): Promise<unknown>;
  };
};
export async function readNativeSettings(
  cwd: string,
  enabled: boolean,
  reader?: (name: string, cwd: string) => Promise<unknown>,
  api?: PluginSettingsApi,
): Promise<SettingsSnapshot> {
  if (!enabled) return { status: "standalone", preferences: {}, ignored: [] };
  if (typeof cwd !== "string" || !cwd)
    return { status: "unavailable", preferences: {}, ignored: [], reason: "No native project scope." };
  if (reader) {
    try {
      return { ...validateNativePreferences(await reader(PLUGIN_NAME, cwd)), transport: "injected" };
    } catch {
      return { status: "unavailable", preferences: {}, ignored: [], reason: "Native settings reader failed." };
    }
  }
  try {
    if (typeof api?.getPluginSettings !== "function") throw new Error("Native reader not provided");
    return { ...validateNativePreferences(await api.getPluginSettings(PLUGIN_NAME, cwd)), transport: "native-api" };
  } catch {
    try {
      return { ...validateNativePreferences(await readThroughNativeCli(cwd)), transport: "native-cli" };
    } catch {
      return {
        status: "unavailable",
        preferences: {},
        ignored: [],
        reason:
          "Native plugin settings API and verified CLI fallback unavailable. Legacy profile remains authoritative; no lockfile fallback or writes.",
      };
    }
  }
}
// PluginManager.setPluginSetting writes the user plugin runtime config; reads
// still merge project plugin overrides above it.
export async function writeNativeSetting(
  cwd: string,
  key: NativeSettingKey,
  value: NativeSettingValue,
  writer?: NativeSettingWriter,
  api?: PluginSettingsApi,
  preferences?: NativePreferences,
): Promise<void> {
  if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA, key))
    throw new Error(`Unknown native setting: ${String(key)}`);
  const field = SETTINGS_SCHEMA[key];
  const custom = preferences ? customPresetsFromPreferences(preferences) : undefined;
  if (!validNativeValue(key, field, value, custom)) throw new Error(`Invalid value for native setting ${key}.`);
  if (typeof cwd !== "string" || !cwd) throw new Error("No native project scope.");
  if (writer !== undefined) {
    if (typeof writer !== "function") throw new Error("Invalid native settings writer.");
    await writer(PLUGIN_NAME, cwd, key, value);
    return;
  }
  const Manager = api?.PluginManager;
  if (typeof Manager === "function" && typeof Manager.prototype?.setPluginSetting === "function") {
    await new Manager(cwd).setPluginSetting(PLUGIN_NAME, key, value);
    return;
  }
  await writeThroughNativeCli(cwd, key, value);
}
