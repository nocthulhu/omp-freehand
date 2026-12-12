// Config editor field, option, and result types.
import type { NativeSettingKey, NativeSettingValue } from "./schema.ts";
import type { TargetConfig } from "./targets.ts";
import type { CustomPresetDefinition } from "./custom-presets.ts";
export type ConfigEditorChoice = { value: NativeSettingValue | undefined; label: string; description?: string };
export type ConfigNumberRange = { min: number; max: number; step: number; defaultValue: number };
export type ConfigEditorField = {
  key: NativeSettingKey;
  label: string;
  help: string;
  base: ConfigEditorChoice;
  choices?: readonly ConfigEditorChoice[];
  range?: ConfigNumberRange;
};
export type ConfigEditorPreset = { label: string; detail: string; config: TargetConfig };
export type ConfigEditorOptions = {
  title: string;
  note?: string;
  effectiveSource?: string;
  readOnlyReason?: string;
  start: TargetConfig | undefined;
  defaults: CustomPresetDefinition;
  sections: readonly { name: string; keys: readonly NativeSettingKey[] }[];
  field: (key: NativeSettingKey, draft: CustomPresetDefinition) => ConfigEditorField;
  presets: readonly ConfigEditorPreset[];
  supportsInheritance?: boolean;
  supportsSnapshot?: boolean;
  reviewLines?: (config: TargetConfig | undefined) => string[];
  // start stays the saved baseline for changed() and review; initialDraft only seeds the draft.
  initialDraft?: TargetConfig | undefined;
  initialLoadedName?: string;
  enablePresetKey?: boolean;
  topTabs?: {
    labels: readonly string[];
    active: number;
    selectedBanner?: string;
    activeBanner?: string;
    liveBanner?: string;
  };
  onTabKey?: (tabIndex: number) => void;
};
export type ConfigEditorResult =
  | { action: "save"; config: TargetConfig | undefined; confirmed?: boolean }
  | { action: "snapshot"; config: CustomPresetDefinition }
  | { action: "cancel" };
export type ConfigEditorHost = { size(): { columns: number; rows: number }; requestRender(): void };
export type ConfigEditorTheme = {
  fg(color: "accent" | "muted" | "warning", text: string): string;
  bold(text: string): string;
};
export type ConfigEditorComponent = {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
};
