import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

import { createRuntime } from "./runtime/context.ts";
import type { FreehandOptions } from "./runtime/context.ts";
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

export type { FreehandHost } from "./runtime/context.ts";
export default function freehand(pi: ExtensionAPI, options: FreehandOptions = {}) {
  if (
    typeof pi?.on !== "function" ||
    typeof pi?.registerCommand !== "function" ||
    typeof pi?.registerTool !== "function" ||
    typeof pi?.getActiveTools !== "function" ||
    typeof pi?.setActiveTools !== "function" ||
    !pi.zod
  )
    return;
  const R = createRuntime(pi, options);
  // Groups register their functions on the shared runtime context; later
  // groups and hooks reach them through the typed runtime at call time.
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
