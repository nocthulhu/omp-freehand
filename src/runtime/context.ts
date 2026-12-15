import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

import { createCompletionCheck } from "../completion-check.ts";
import type { CompletionCheck, CompletionExec } from "../completion-check.ts";
import type { State } from "../common.ts";
import { createNativeAdapter } from "../native.ts";
import type { NativeAdapter, NativeContext } from "../native.ts";
import type { DescriptiveReport } from "../prompt.ts";
import type { FreehandReminderState } from "../reminders.ts";
import type { ContextEditMeasurement } from "../resources.ts";
import type {
  NativeSettingWriter,
  PluginSettingsApi,
  ModelRule,
  PresetTarget,
  ResolvedReminderSettings,
  RoutingInventory,
  SettingsSnapshot,
} from "../settings.ts";
import type { TranscriptBuildCache, TranscriptDoc } from "../transcript.ts";
import type { UpdateCheckOptions, UpdateCheckResult } from "../update-check.ts";
import type { createRouting } from "./routing.ts";
import type { createMode } from "./mode.ts";
import type { createUsageEdits } from "./edits.ts";
import type { createToolProfile } from "./profile.ts";
import type { createGrants } from "./grants.ts";
import type { createContextTool } from "./tool.ts";
import type { createLifecycle } from "./lifecycle.ts";
import type { createTransactions } from "./transactions.ts";
import type { createTranscriptCommands } from "./transcript-commands.ts";
import type { createTurnHooks } from "./turn-hooks.ts";
import type { createSettingsReload } from "./settings-reload.ts";
import type { createFreehandCommand } from "./command.ts";

export type AgentContext = {
  agent?: { kind?: string; name?: string };
  sessionManager?: { getSessionId?(): string | null };
};
export type FileRuntime = {
  appliedToolEdits?: Map<string, string>;
  path?: string;
  pathKind?: "native" | "temp";
  localUrl?: string | null;
  lastDoc?: TranscriptDoc;
  written?: unknown[];
  status?: string | null;
  raw?: unknown[];
  writtenStat?: { size: number; mtimeMs: number };
  adoptedStat?: { size: number; mtimeMs: number };
  meterCache?: { turn: number; text: string | null };
  lastMeterTurnIndex?: number;
  lastMeterObservedTurn?: number;
  meterRun?: number;
  lastMeterRun?: number;
  pendingMeter?: boolean;
  activeTurn?: number;
  descriptive?: DescriptiveReport;
  buildCache?: TranscriptBuildCache;
  pendingTransaction?: { owner: string; id: string };
  lastMeasurement?: ContextEditMeasurement & { transactionId?: string; source?: string; at?: number };
  recoveryChecked?: boolean;
  deferred?: boolean;
  lastRequestModel?: string | null;
  lastRequestAt?: number;
  reminder?: FreehandReminderState;
  reminderSettings?: ResolvedReminderSettings;
  reminderBatch?: { key: string; result: Promise<{ additionalContext: string } | undefined> };
  footerActionable?: boolean;
};
export type HookUi = {
  notify: (message: string, level?: string) => void;
  select?: (title: string, options: string[]) => Promise<string | null | undefined>;
  input?: (title: string, placeholder?: string) => Promise<string | null | undefined>;
  editor?: (title: string, prefill: string) => Promise<string | null | undefined>;
  custom?: (...args: unknown[]) => Promise<unknown>;
  formDialog?: (...args: unknown[]) => Promise<unknown> | unknown;
};
export type HookCtx = {
  cwd: string;
  hasUI?: boolean;
  agent?: { kind?: string; name?: string; id?: string };
  model?: {
    provider?: string;
    id?: string;
    api?: string;
    contextWindow?: unknown;
    cost?: { input?: number; cacheRead?: number; cacheWrite?: number };
  };
  localProtocolOptions?: NativeContext["localProtocolOptions"];
  sessionManager: {
    getSessionId(): string | null;
    getBranch(): unknown[];
    getHeader?(): { timestamp?: unknown } | null;
    getArtifactsDir?(): string | null;
  };
  ui: HookUi;
  skills?: unknown;
  getContextUsage?: () => unknown;
  waitForIdle?: () => unknown;
  hideSkill?: (name: string) => Promise<unknown>;
  unhideSkill?: (name: string) => Promise<unknown>;
  getSystemPrompt?: () => Promise<unknown>;
};
// The slice of the host zod API the context tool schema uses.
export interface ZodSchemaLike {
  optional(): ZodSchemaLike;
}
export interface ZodLike {
  object(shape: Record<string, ZodSchemaLike>): ZodSchemaLike;
  string(): ZodSchemaLike;
  number(): ZodSchemaLike;
  enum(values: readonly string[]): ZodSchemaLike;
  array(schema: ZodSchemaLike): ZodSchemaLike;
}
// The host extension API as this plugin uses it. Registered handlers keep
// their own event/parameter types; the host only ever calls them back.
export interface PiApi {
  zod: ZodLike;
  on(event: string, handler: (event: never, ctx: HookCtx) => unknown): void;
  registerTool(definition: {
    name: string;
    label?: string;
    loadMode?: string;
    description: string;
    parameters: unknown;
    execute: (
      id: string,
      params: never,
      signal: AbortSignal | undefined,
      update: unknown,
      ctx: HookCtx,
    ) => Promise<unknown>;
  }): void;
  registerCommand(
    name: string,
    definition: { description: string; handler: (args: string, ctx: HookCtx) => Promise<unknown> | unknown },
  ): void;
  getActiveTools(): string[];
  setActiveTools(tools: readonly string[]): Promise<unknown>;
  getAllTools(): Array<{ name: string; [key: string]: unknown }>;
  getThinkingLevel(): string | null | undefined;
  setThinkingLevel(level: string): unknown;
  appendEntry(entryType: string, payload: unknown): Promise<unknown> | unknown;
  exec?: CompletionExec;
}
// OMP's own APIs, passed in by the plugin entry (index.ts) through static
// imports that OMP maps to its live modules. Absent in tests.
export type FreehandHost = PluginSettingsApi & {
  lookup?: (id: string) => unknown;
  findScopedSettings?: (cwd?: string) => unknown;
  presetRoles?: (ctx: HookCtx, rules: readonly ModelRule[]) => readonly string[];
  matchedRoles?: (ctx: HookCtx, roles: readonly string[]) => readonly string[];
  // Reads what a sub-agent's matchedRoles needs before its first routing decision.
  prepareAgentRoles?: (ctx: HookCtx) => Promise<void>;
  routingInventory?: (ctx: HookCtx, rules: readonly ModelRule[]) => Promise<RoutingInventory>;
};
export type FreehandOptions = {
  readSettings?: (name: string, cwd: string) => Promise<unknown>;
  writeSetting?: NativeSettingWriter;
  nativeAdapter?: () => NativeAdapter;
  host?: FreehandHost;
  checkUpdate?: (options?: UpdateCheckOptions) => Promise<UpdateCheckResult>;
};
export type IsolatedSession = { snapshot: SettingsSnapshot | undefined; target: PresetTarget; rebuild: boolean };
// State created up front; each runtime group adds its functions to it and
// reaches the others through them at call time (construction order only
// guarantees the base fields).
export type BaseRuntime = {
  pi: PiApi;
  z: ZodLike;
  options: FreehandOptions;
  native: NativeAdapter;
  completionCheck: CompletionCheck;
  states: Map<string, State>;
  sessionAgents: Map<string, { kind: string | undefined; name: string | undefined }>;
  isolatedSessions: Map<string, IsolatedSession>;
  sessionPresets: Map<string, string>;
  runtimes: WeakMap<State, FileRuntime>;
  rebuildNext: Set<string>;
  registeredLoadMode: "essential" | "discoverable";
  registered: boolean;
  liveAgentScope: string | null;
  liveModelRules: string | null;
  updateCheckTriggered: boolean;
  get: (ctx: AgentContext) => State | undefined;
  isMainAgent: (ctx: { agent?: { kind?: string } } | undefined | null) => boolean;
  rt: (s: State) => FileRuntime;
};
export type Runtime = BaseRuntime &
  ReturnType<typeof createRouting> &
  ReturnType<typeof createMode> &
  ReturnType<typeof createUsageEdits> &
  ReturnType<typeof createToolProfile> &
  ReturnType<typeof createGrants> &
  ReturnType<typeof createContextTool> &
  ReturnType<typeof createLifecycle> &
  ReturnType<typeof createTransactions> &
  ReturnType<typeof createTranscriptCommands> &
  ReturnType<typeof createTurnHooks> &
  ReturnType<typeof createSettingsReload> &
  ReturnType<typeof createFreehandCommand>;
// All sessions in this OMP process write the same user plugin settings file.
// Serialize the read-review-write/commit critical section so two managers cannot
// interleave a stale read with a write. This is optimistic serialization, not a
// native compare-and-swap: the post-review conflict re-read is the real guard.
// Module-scoped because the settings file is process-wide, one per OMP process.
let settingsWriteChain: Promise<unknown> = Promise.resolve();
export function withSettingsWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = settingsWriteChain.then(fn, fn);
  // Keep the chain alive regardless of outcome; callers handle their own errors.
  settingsWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
export function createRuntime(pi: ExtensionAPI, options: FreehandOptions): Runtime {
  // The host API type is opaque at the boundary; everything past here uses
  // the typed PiApi view of the same object.
  const hostPi = pi as unknown as PiApi;
  const runtimes = new WeakMap<State, FileRuntime>();
  const sessionAgents = new Map<string, { kind: string | undefined; name: string | undefined }>();
  const states = new Map<string, State>();
  const get = (ctx: AgentContext): State | undefined => {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (!id) return undefined;
    const known = sessionAgents.get(id);
    if (!known || known.kind !== ctx?.agent?.kind) return undefined;
    const name = typeof ctx?.agent?.name === "string" ? ctx.agent.name.trim().toLowerCase() : undefined;
    if (known.kind === "sub" && known.name !== name) return undefined;
    return states.get(id);
  };
  const isMainAgent = (ctx: { agent?: { kind?: string } } | undefined | null) => ctx?.agent?.kind === "main";
  const rt = (s: State): FileRuntime => {
    let r = runtimes.get(s);
    if (!r) {
      r = {};
      runtimes.set(s, r);
    }
    return r;
  };
  const base: BaseRuntime = {
    pi: hostPi,
    z: hostPi.zod,
    options,
    get,
    isMainAgent,
    rt,
    states,
    sessionAgents,
    runtimes,
    isolatedSessions: new Map(),
    sessionPresets: new Map(),
    rebuildNext: new Set(),
    registeredLoadMode: "essential",
    registered: false,
    liveAgentScope: null,
    liveModelRules: null,
    updateCheckTriggered: false,
    native: options.nativeAdapter?.() ?? createNativeAdapter(),
    completionCheck: createCompletionCheck(),
  };
  // Group functions are assigned onto this object by the caller (core.ts)
  // before any hook runs; the cast is the one composition boundary.
  return base as unknown as Runtime;
}
