// Config editor layout helpers and pure value helpers.
import type {
  ConfigEditorField,
  ConfigEditorOptions,
  ConfigEditorPreset,
  ConfigNumberRange,
} from "./config-editor-types.ts";
import type { NativeSettingKey } from "./schema.ts";
import type { TargetConfig } from "./targets.ts";
import type { CustomPresetDefinition } from "./custom-presets.ts";
export const configOverlayOptions = {
  overlay: true,
  fullscreen: true, // OMP native surfaces; the terminal overlay API uses overlayOptions.
  overlayOptions: { fullscreen: true, width: "100%", maxHeight: "100%", anchor: "top-center", margin: 0 },
} as const;

export function settingsViewport(columns: number): { width: number; padding: string } {
  const width = Math.min(columns, 136);
  return { width, padding: " ".repeat(Math.floor((columns - width) / 2) + 2) };
}

export function followListCursor(offset: number, selected: number, capacity: number, count: number): number {
  const visible = Math.min(Math.max(offset, selected - capacity + 1), selected);
  return Math.max(0, Math.min(visible, count - capacity));
}

export type CeMode =
  | { kind: "presets" | "choices"; index: number }
  | { kind: "number"; text: string; replace: boolean; error?: string }
  | { kind: "review"; scroll: number }
  | { kind: "detail"; scroll: number }
  | { kind: "search"; query: string; index: number }
  | { kind: "dirty"; intent: "cancel"; index: number }
  | { kind: "dirty"; intent: "load-preset"; preset?: ConfigEditorPreset; index: number }
  | { kind: "dirty"; intent: "switch-tab"; tabIndex: number; index: number };

export type CeListRow = { label: string; value?: string; edited?: boolean };

export const ceNoKeys: readonly NativeSettingKey[] = [];
export const ceMinColumns = 40;
export const ceMinRows = 12;
export const ceCycle = (index: number, delta: number, size: number) => (size > 0 ? (index + delta + size) % size : 0);

/** A value is valid when it lies in [min, max] and on the min + k*step grid. */
export function ceValidNumber(range: ConfigNumberRange, value: number): boolean {
  const steps = (value - range.min) / range.step;
  return (
    Number.isFinite(value) && value >= range.min && value <= range.max && Math.abs(steps - Math.round(steps)) < 1e-9
  );
}
/** One grid step from current (snapped onto the grid first), clamped to [min, max]. */
export function ceSteppedValue(range: ConfigNumberRange, current: number, delta: number): number {
  const from = Number.isFinite(current) ? current : range.min;
  const top = Math.floor((range.max - range.min) / range.step + 1e-9);
  return range.min + Math.min(top, Math.max(0, Math.round((from - range.min) / range.step) + delta)) * range.step;
}

export function ceTargetConfigsEqual(a: TargetConfig | undefined, b: TargetConfig | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a === "stock" || b === "stock") return false;
  if (a.base !== b.base) return false;
  const keys = new Set([...Object.keys(a.overrides), ...Object.keys(b.overrides)]);
  for (const key of keys) {
    if (a.overrides[key as NativeSettingKey] !== b.overrides[key as NativeSettingKey]) return false;
  }
  return true;
}

export function ceDefaultReviewLines(
  options: ConfigEditorOptions,
  before: TargetConfig | undefined,
  after: TargetConfig | undefined,
  fieldFor: (key: NativeSettingKey, draft: CustomPresetDefinition) => ConfigEditorField,
): string[] {
  const lines: string[] = [];
  if (after === undefined) {
    lines.push("Remove this exact configuration. Models and Agents rules apply; with no match, OMP runs unchanged.");
    return lines;
  }
  if (after === "stock") {
    lines.push("Use Full OMP (stock) for this target: Freehand stays out completely.");
    return lines;
  }
  if (!before) lines.push(`Create an exact configuration (based on ${after.base}).`);
  else if (before === "stock") lines.push(`Replace Full OMP with active configuration (based on ${after.base}).`);
  else if (before.base !== after.base) lines.push(`Based on: ${before.base} → ${after.base}`);
  const ref = before && before !== "stock" ? before : options.defaults;
  for (const sec of options.sections) {
    for (const key of sec.keys) {
      const was = ref.overrides[key];
      const now = after.overrides[key];
      if (was === now && (before && before !== "stock" ? before.base : options.defaults.base) === after.base) continue;
      const f = fieldFor(key, after);
      const fromText =
        was === undefined
          ? fieldFor(key, ref).base.label
          : (f.choices?.find((c) => c.value === was)?.label ?? String(was));
      const toText = now === undefined ? f.base.label : (f.choices?.find((c) => c.value === now)?.label ?? String(now));
      if (fromText !== toText) lines.push(`${f.label}: ${fromText} → ${toText}`);
    }
  }
  if (Object.keys(after.overrides).length === 0 && options.supportsInheritance) {
    lines.push(
      `Note: even with all fields same as ${after.base}, this exact config shadows routing rules. Use X to inherit routing instead.`,
    );
  }
  return lines.length ? lines : [`Save configuration based on ${after.base}.`];
}
