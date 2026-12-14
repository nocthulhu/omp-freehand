// Workspace public types, row model types, and shared tab constants.
import { PRESET_SPECTRUM } from "../settings.ts";
import type { ConfigTarget, TargetConfig, PresetTarget, RoutingInventory, SettingsSnapshot } from "../settings.ts";
import type { ConfigEditorHost, ConfigEditorTheme, ConfigEditorResult } from "./config-editor-types.ts";
import type { FreehandSessionCommand, PresetDraft } from "../ui.ts";
import { configOverlayOptions } from "./config-editor-helpers.ts";
export type WorkspaceTab = "targets" | "config" | "presets" | "advanced";

export type WorkspaceAction =
  | { kind: "cancel" }
  | {
      kind: "edit-target";
      target: ConfigTarget;
      result: ConfigEditorResult;
      before?: TargetConfig;
      defaults?: PresetDraft;
    }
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

export type SwTabMeta = { id: WorkspaceTab; label: string };
export type SwScope = "models" | "roles";
export type SwListKey = "models" | "roles" | "presets" | "advanced";
export type SwBuiltin = (typeof PRESET_SPECTRUM)[number];
export type SwPreset = { name: string; config: TargetConfig };

export const swTabs: readonly SwTabMeta[] = [
  { id: "targets", label: "1 Targets" },
  { id: "presets", label: "2 Presets" },
  { id: "config", label: "3 Config" },
  { id: "advanced", label: "4 Advanced" },
];
export const swTabLabels = swTabs.map((tab) => tab.label);
export const swPresetsTab = swTabs.findIndex((tab) => tab.id === "presets");
export const swConfigTab = swTabs.findIndex((tab) => tab.id === "config");
export const swKindWords: Readonly<Record<ConfigTarget["kind"], string>> = { model: "Model", role: "Role" };
export const swManagerDocs = ["customPresets", "targetConfigs"] as const;
export const swMinColumns = 40;
export const swMinRows = 12;
export const swWideColumns = 96;
export const swOnboardingHint =
  "No configs assigned yet — Models and Agents rules still apply, then stock OMP, until you configure a Model or Role exact config.";
export const swPresetHint =
  "Enter loads this preset into 3 Config for the selected target. It is a preview: nothing is saved until you save there.";
export const swSessionScope =
  "Scope: this session only. Saved settings and other sessions stay unchanged. No new effort grant is created.";
export const swBuiltinLockedNotice = "Built-in presets are permanent and cannot be renamed or deleted.";

export type SwRowKind =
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

export type SwRow = {
  label: string;
  badge: string;
  searchText: string;
  detailTitle: string;
  detailLines: string[];
  kind: SwRowKind;
};

export type SwConfirm = {
  title: string;
  lines: string[];
  scroll: number;
  run: Extract<WorkspaceAction, { kind: "session-preset" | "reset-rules" | "reset-all-targets" }>;
};

export type SwMode =
  | { kind: "search"; query: string; index: number }
  | { kind: "detail"; title: string; lines: string[]; scroll: number }
  | { kind: "confirm"; confirm: SwConfirm };

export type SwWorkspaceUi = {
  custom(
    factory: (
      host: ConfigEditorHost,
      theme: ConfigEditorTheme,
      keys: unknown,
      done: (action: WorkspaceAction) => void,
    ) => unknown,
    opts: typeof configOverlayOptions,
  ): Promise<WorkspaceAction | undefined>;
};
