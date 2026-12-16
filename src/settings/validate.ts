// Pure checks of a value against its schema field. Text-setting grammars
// (models, agents, customPresets, targetConfigs) are checked by native-io.ts,
// which composes this with its text validators; keeping this leaf free of
// parser imports keeps the settings module graph acyclic.
import type { NativeSettingField } from "./schema.ts";

export function nativeSettingValueValid(field: NativeSettingField, v: unknown): boolean {
  if (field.type === "enum") return typeof v === "string" && (field.values as readonly string[]).includes(v);
  if (field.type === "boolean") return typeof v === "boolean";
  if (field.type === "string") return typeof v === "string";
  return (
    typeof v === "number" &&
    Number.isInteger(v) &&
    v >= field.min &&
    v <= field.max &&
    (field.step <= 0 || (v - field.min) % field.step === 0)
  );
}
