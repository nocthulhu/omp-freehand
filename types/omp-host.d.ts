// Minimal ambient declarations for the host modules src imports from
// @oh-my-pi/*. The real modules only exist inside OMP at runtime; tests stub
// them (tests/fixtures/host-stub.mjs). Shapes here cover only what src uses.

// A settings-registry handle (see native.ts AnyHandle for the adapter view).
interface FreehandHostSettingHandle {
  id?: string;
  get(...args: unknown[]): unknown;
  override(...args: unknown[]): void;
  [key: string]: unknown;
}

// Any host API member: an opaque callback-style function. src registers
// handlers/tools/commands through it and reads results back as unknown,
// narrowing at each use site.
type FreehandHostApiFn = (...args: unknown[]) => unknown;

declare module "@oh-my-pi/pi-coding-agent" {
  // src passes the API through opaquely (registering tools/commands/events);
  // the concrete host type is not modeled here.
  export interface ExtensionAPI {
    [key: string]: FreehandHostApiFn;
  }

  export interface ExtensionContextModel {
    provider?: string;
    id?: string;
    [key: string]: unknown;
  }

  export interface ExtensionContext {
    cwd: string;
    model?: ExtensionContextModel | null;
    models?: {
      resolve?(pattern: string): ExtensionContextModel | undefined | null;
      list?(): ExtensionContextModel[];
      [key: string]: unknown;
    };
    agent?: unknown;
    [key: string]: unknown;
  }
}

declare module "@oh-my-pi/pi-coding-agent/config/settings" {
  export function findScopedSettings(cwd?: string): unknown;
}

declare module "@oh-my-pi/pi-coding-agent/config/registry" {
  export function lookup(name: string): unknown;
}

declare module "@oh-my-pi/pi-coding-agent/extensibility/plugins" {
  export function getPluginSettings(...args: unknown[]): Promise<unknown>;
  export class PluginManager {
    [key: string]: unknown;
  }
}

declare module "@oh-my-pi/pi-coding-agent/session/context-settings" {
  export const cfgCompactionDropUseless: FreehandHostSettingHandle;
  export const cfgCompactionIdleEnabled: FreehandHostSettingHandle;
  export const cfgCompactionModelThresholds: FreehandHostSettingHandle;
  export const cfgCompactionModelThresholdsEnabled: FreehandHostSettingHandle;
  export const cfgCompactionSupersedeReads: FreehandHostSettingHandle;
  export const cfgCompactionThresholdPercent: FreehandHostSettingHandle;
  export const cfgCompactionThresholdTokens: FreehandHostSettingHandle;
}

declare module "@oh-my-pi/pi-coding-agent/session/settings" {
  export const cfgProvidersCacheWarmingStrategy: FreehandHostSettingHandle;
  export const cfgSkillful: FreehandHostSettingHandle;
  export const cfgSystemPromptTemplates: FreehandHostSettingHandle;
}

declare module "@oh-my-pi/pi-coding-agent/tools/settings" {
  export const cfgTodoMidRunNudges: FreehandHostSettingHandle;
  export const cfgTodoReminders: FreehandHostSettingHandle;
  export const cfgToolsIntentTracing: FreehandHostSettingHandle;
  export const cfgToolsOutputMaxColumns: FreehandHostSettingHandle;
}

declare module "@oh-my-pi/pi-coding-agent/export/ttsr-settings" {
  export const cfgTtsrEnabled: FreehandHostSettingHandle;
}

declare module "@oh-my-pi/pi-coding-agent/exec/settings" {
  export const cfgShellMinimizerEnabled: FreehandHostSettingHandle;
}

declare module "@oh-my-pi/pi-coding-agent/internal-urls/local-root" {
  export function resolveLocalRoot(
    options: {
      getArtifactsDir?: () => string | null;
      getSessionId?: () => string | null;
    },
    platform?: string,
  ): string;
}

// The native session projection resolves compaction and tree boundaries in raw branch entries.
declare module "@oh-my-pi/pi-coding-agent/session/session-context" {
  export function buildSessionContext(
    entries: unknown[],
    leafId?: string | null,
    byId?: Map<string, unknown>,
    options?: { model?: unknown },
  ): { messages: unknown[] };
}
