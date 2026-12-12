import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

import type { NativeSettingWriter, PluginSettingsApi, ModelRule, RoutingInventory } from "./settings.ts";
import type { NativeAdapter } from "./native.ts";
import type { resolveProfilePath } from "./compat.ts";
import { readInterventionSettings } from "./interventions.ts";
import { createRuntime } from "./runtime/context.ts";
import { createRouting } from "./runtime/routing.ts";
import { createMode } from "./runtime/mode.ts";
import { createUsageEdits } from "./runtime/edits.ts";
import { createToolProfile } from "./runtime/profile.ts";
import { createGrants } from "./runtime/grants.ts";
import { createContextTool } from "./runtime/tool.ts";
import { createLifecycle } from "./runtime/lifecycle.ts";
import { createTransactions } from "./runtime/transactions.ts";
import { createTranscriptCommands } from "./runtime/transcript-commands.ts";
import { createTurnHooks } from "./runtime/turn-hooks.ts";
import { createSettingsReload } from "./runtime/settings-reload.ts";
import { createFreehandCommand } from "./runtime/command.ts";

// OMP's own APIs, passed in by the plugin entry (index.ts) through static
// imports that OMP maps to its live modules. Absent in tests and old hosts.
export type FreehandHost = PluginSettingsApi & {
  getAgentDir?: () => unknown;
  lookup?: Parameters<typeof readInterventionSettings>[1];
  findScopedSettings?: (cwd?: string) => unknown;
  presetRoles?: (ctx: any, rules:readonly ModelRule[]) => readonly string[];
  matchedRoles?: (ctx: any, roles: readonly string[]) => readonly string[];
  routingInventory?: (ctx: any, rules:readonly ModelRule[]) => Promise<RoutingInventory>;
};
export default function freehand(pi: ExtensionAPI, options: {nativeSettings?:boolean;readSettings?:(name:string,cwd:string)=>Promise<unknown>;writeSetting?:NativeSettingWriter;resolvePath?:typeof resolveProfilePath;nativeAdapter?:()=>NativeAdapter;host?:FreehandHost} = {}) {
  if(typeof pi?.on!=="function"||typeof pi?.registerCommand!=="function"||typeof pi?.registerTool!=="function"||typeof pi?.getActiveTools!=="function"||typeof pi?.setActiveTools!=="function"||!pi.zod)return;
  const R = createRuntime(pi, options);
  // Groups register their functions on the shared runtime context; later
  // groups and hooks reach them through context aliases at call time.
  Object.assign(R, createRouting(R));
  Object.assign(R, createMode(R));
  Object.assign(R, createUsageEdits(R));
  Object.assign(R, createToolProfile(R));
  Object.assign(R, createGrants(R));
  Object.assign(R, createContextTool(R));
  Object.assign(R, createLifecycle(R));
  Object.assign(R, createTransactions(R));
  Object.assign(R, createTranscriptCommands(R));
  Object.assign(R, createTurnHooks(R));
  Object.assign(R, createSettingsReload(R));
  Object.assign(R, createFreehandCommand(R));
}
