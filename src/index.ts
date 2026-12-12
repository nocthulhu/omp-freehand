import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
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
import type { ModelRule } from "./settings.ts";
import freehand, { type FreehandHost } from "./core.ts";
import { createNativeAdapter, type HostHandles } from "./native.ts";

// Structural handles matched to the host's handles; the host's generic handle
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
  get compactionExperimentalContextManagement() {
    return typeof lookup === "function" ? lookup("compaction.experimentalContextManagement") : undefined;
  },
  resolveLocalRoot,
} as unknown as HostHandles;
type InventoryHost = {
  discoverAgents?: (cwd: string) => Promise<{ agents: readonly { name: string }[] }>;
};
function assignedRoles(ctx: ExtensionContext, rules: readonly ModelRule[]): string[] {
  const current = ctx.model,
    models = ctx.models;
  if (!current || typeof models?.resolve !== "function") return [];
  const matches: string[] = [];
  for (const { pattern } of rules) {
    if (!pattern.startsWith("@")) continue;
    const role = pattern.slice(1);
    if (matches.includes(role)) continue;
    const model = models.resolve(pattern);
    if (model && model.provider === current.provider && model.id === current.id) matches.push(role);
  }
  return matches;
}
// Role names are trimmed, lowercase and carry no leading "@" (OMP's role-table keys).
function liveRoleName(name: unknown): string {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .trim();
}
// Read OMP live modelRoles record via handle.get(findScopedSettings(cwd)).
function liveRoleRecord(ctx: ExtensionContext): Record<string, string> {
  const out: Record<string, string> = {};
  const ingest = (raw: unknown) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const role = liveRoleName(k);
      if (!role) continue;
      if (!(role in out)) out[role] = typeof v === "string" ? v.trim() : "";
    }
  };
  try {
    const handle: unknown = lookup("modelRoles");
    const scoped: unknown = findScopedSettings?.(ctx.cwd);
    if (typeof handle === "object" && handle !== null && "get" in handle && typeof handle.get === "function") {
      if (scoped !== undefined && scoped !== null) ingest(handle.get(scoped));
      if (!Object.keys(out).length) ingest(handle.get());
    } else if (typeof handle === "object" && handle !== null && "value" in handle) {
      ingest(handle.value);
    } else {
      ingest(handle);
    }
  } catch {
    /* registry unreadable */
  }
  return out;
}
// provider/id a role resolves to right now; undefined when it does not resolve.
function stripModelEffort(spec: string): string | undefined {
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash < 1) return undefined;
  const provider = trimmed.slice(0, slash);
  let id = trimmed.slice(slash + 1);
  // Strip optional trailing thinking-effort suffix (:off|:minimal|:low|:medium|:high|:xhigh|:max|:auto)
  id = id.replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/i, "");
  return provider && id ? `${provider}/${id}` : undefined;
}
function roleModelKey(ctx: ExtensionContext, role: string, record?: Record<string, string>): string | undefined {
  try {
    const model = ctx.models?.resolve?.(`@${role}`);
    if (model?.provider && model?.id) return `${model.provider}/${model.id}`;
  } catch {
    /* fall back to configured string */
  }
  const raw = record?.[role];
  return raw ? stripModelEffort(raw) : undefined;
}
// True when a role resolves to the session's current model (same provider and id).
function roleResolvesToCurrent(ctx: ExtensionContext, role: string, record?: Record<string, string>): boolean {
  const current = ctx.model;
  if (!current?.provider || !current?.id) return false;
  const currentKey = `${current.provider}/${current.id}`;
  return roleModelKey(ctx, role, record) === currentKey;
}
// The role an agent prefers when several configured roles match: "default" for the main agent,
// the agent's own name for a sub-agent, and nothing otherwise.
function agentPreferredRole(ctx: ExtensionContext): string {
  const agent: unknown = "agent" in ctx ? ctx.agent : undefined;
  if (typeof agent !== "object" || agent === null) return "";
  const kind: unknown = "kind" in agent ? agent.kind : undefined;
  if (kind === "main") return "default";
  return kind === "sub" && "name" in agent ? liveRoleName(agent.name) : "";
}

export default function plugin(pi: ExtensionAPI) {
  // The injected host namespace exposes discovery; importing the bare SDK at
  // runtime does not resolve in a loaded extension.
  const sdk = (pi as unknown as { pi?: InventoryHost }).pi;
  const host = {
    getAgentDir,
    lookup,
    findScopedSettings,
    getPluginSettings,
    PluginManager,
    presetRoles: assignedRoles,
    // Configured roles that resolve to this session's model; the agent's own role leads.
    matchedRoles(ctx: ExtensionContext, configuredRoles: readonly string[]): string[] {
      if (!ctx) return [];
      const names = [...new Set(configuredRoles.map(liveRoleName).filter(Boolean))];
      const record = liveRoleRecord(ctx);
      const matched = names.filter((role) => roleResolvesToCurrent(ctx, role, record));
      if (!matched.length) return matched;
      const preferred = agentPreferredRole(ctx);
      return preferred && matched.includes(preferred)
        ? [preferred, ...matched.filter((role) => role !== preferred)]
        : matched;
    },
    async routingInventory(ctx: ExtensionContext, rules: readonly ModelRule[]) {
      const agents = await sdk?.discoverAgents?.(ctx.cwd).catch(() => undefined);
      const models = ctx.models?.list?.();
      const canResolve = typeof ctx.models?.resolve === "function";
      // Live OMP roles plus any @role rule that resolves; each role's bound model rides along.
      const ruleRoles = rules
        .flatMap(({ pattern }) => (pattern.startsWith("@") ? [liveRoleName(pattern)] : []))
        .filter((role) => roleModelKey(ctx, role) !== undefined);
      const record = liveRoleRecord(ctx);
      const live = Object.keys(record);
      const orderedLive = live.includes("default") ? ["default", ...live.filter((name) => name !== "default")] : live;
      const roles = [...new Set([...orderedLive, ...ruleRoles])];
      const roleModels: Record<string, string> = {};
      for (const role of roles) {
        const key = roleModelKey(ctx, role, record);
        if (key) roleModels[role] = key;
      }
      return {
        agents: agents?.agents.map((agent) => agent.name),
        models: models?.map(({ provider, id }) => `${provider}/${id}`),
        roles: roles.length || canResolve ? roles : undefined,
        roleModels: Object.keys(roleModels).length || canResolve ? roleModels : undefined,
      };
    },
  } as unknown as FreehandHost;
  return freehand(pi, {
    nativeSettings: true,
    host,
    nativeAdapter: () => createNativeAdapter({ loadHost: async () => handles }),
  });
}
