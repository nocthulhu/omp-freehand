import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
// OMP maps static `@oh-my-pi/*` imports in a loaded extension to its own live
// modules; a dynamic import() from plugin code is not mapped. Keep every host
// import here so core and its tests stay free of the host package.
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { getPluginSettings, PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import {
  cfgCompactionDropUseless,
  cfgCompactionIdleEnabled,
  cfgCompactionModelThresholds,
  cfgCompactionModelThresholdsEnabled,
  cfgCompactionSupersedeReads,
  cfgCompactionThresholdPercent,
  cfgCompactionThresholdTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
  cfgProvidersCacheWarmingStrategy,
  cfgSkillful,
  cfgSystemPromptTemplates,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import {
  cfgTodoMidRunNudges,
  cfgTodoReminders,
  cfgToolsIntentTracing,
  cfgToolsOutputMaxColumns,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import { cfgTtsrEnabled } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import { cfgShellMinimizerEnabled } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-root";
import freehand, { type FreehandHost } from "./core.ts";
import { createNativeAdapter, type HostHandles } from "./native.ts";

// Structural handles verified against OMP 19.4.10; the host's generic handle
// types do not unify with the adapter's minimal structural view.
const handles = {
  findScopedSettings,
  compactionThresholdPercent: cfgCompactionThresholdPercent,
  compactionIdleEnabled: cfgCompactionIdleEnabled,
  compactionThresholdTokens: cfgCompactionThresholdTokens,
  compactionModelThresholdsEnabled: cfgCompactionModelThresholdsEnabled,
  compactionModelThresholds: cfgCompactionModelThresholds,
  compactionSupersedeReads: cfgCompactionSupersedeReads,
  compactionDropUseless: cfgCompactionDropUseless,
  ttsrEnabled: cfgTtsrEnabled,
  intentTracing: cfgToolsIntentTracing,
  outputMaxColumns: cfgToolsOutputMaxColumns,
  shellMinimizerEnabled: cfgShellMinimizerEnabled,
  todoMidRunNudges: cfgTodoMidRunNudges,
  cacheWarmingStrategy: cfgProvidersCacheWarmingStrategy,
  skillful: cfgSkillful,
  todoReminders: cfgTodoReminders,
  systemPromptTemplates: cfgSystemPromptTemplates,
  resolveLocalRoot,
} as unknown as HostHandles;
const host = { getAgentDir, lookup, findScopedSettings, getPluginSettings, PluginManager } as unknown as FreehandHost;

export default function plugin(pi: ExtensionAPI) {
  return freehand(pi, { nativeSettings: true, host, nativeAdapter: () => createNativeAdapter({ loadHost: async () => handles }) });
}
