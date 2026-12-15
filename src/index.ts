import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
// OMP maps static `@oh-my-pi/*` imports in a loaded extension to its own live
// modules; a dynamic import() from plugin code is not mapped. Keep every host
// import here so core and its tests stay free of the host package.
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
import { checkForUpdate } from "./update-check.ts";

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
  get mcpEvalNamespaces() {
    return typeof lookup === "function" ? lookup("mcp.evalNamespaces") : undefined;
  },
  get providersAnthropicCacheKeepalive() {
    return typeof lookup === "function" ? lookup("providers.anthropic.cacheKeepalive") : undefined;
  },
  get providersCacheRetention() {
    return typeof lookup === "function" ? lookup("providers.cacheRetention") : undefined;
  },
  get providersCacheWarming() {
    return typeof lookup === "function" ? lookup("providers.cacheWarming") : undefined;
  },
  get providerAppendOnlyContext() {
    return typeof lookup === "function" ? lookup("provider.appendOnlyContext") : undefined;
  },
  get toolsCommands() {
    return typeof lookup === "function" ? lookup("tools.commands") : undefined;
  },
  get snapcompactToolResults() {
    return typeof lookup === "function" ? lookup("snapcompact.toolResults") : undefined;
  },
  get bashInterceptorEnabled() {
    return typeof lookup === "function" ? lookup("bashInterceptor.enabled") : undefined;
  },
  get toolInterceptorEnabled() {
    return typeof lookup === "function" ? lookup("toolInterceptor.enabled") : undefined;
  },
  resolveLocalRoot,
} as unknown as HostHandles;
type InventoryHost = {
  discoverAgents?: (cwd: string) => Promise<{ agents: readonly { name: string; model?: unknown }[] }>;
};
// The role an agent definition asks for, as OMP's resolveExplicitModelRole reads it: the first
// role alias among its model patterns (`@smol`, legacy `pi/slow`, `*` for default). OMP keeps
// that role identity when the spawn runs another model (fallback or an explicit model).
export function definitionRoles(model: unknown): string[] {
  const specs: unknown[] = Array.isArray(model) ? model : typeof model === "string" ? [model] : [];
  for (const spec of specs.flatMap((value) => (typeof value === "string" ? value.split(",") : []))) {
    const base = spec.trim().replace(/:[^/]*$/, "");
    if (base === "*") return ["default"];
    const prefix = ["@", "pi/"].find((candidate) => base.startsWith(candidate));
    const role = prefix ? liveRoleName(base.slice(prefix.length)) : "";
    if (role) return [role];
  }
  return [];
}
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
// The name a /tan clone of the main conversation reports: OMP spawns it without an agent name,
// so it takes the generic sub-agent name (sdk.ts resolvedAgentName; task spawns pass theirs).
const TAN_CLONE_NAME = "sub";
// Roles OMP records on model_change entries for switches no configured role made: a retry
// fallback, a prewalk handoff, a temporary pick (session-entries.ts), and the internal
// `subagent:<id>` retry role.
const UNASSIGNED_MODEL_CHANGE_ROLES = new Set(["fallback", "prewalk", "temporary"]);
function subAgentName(ctx: ExtensionContext): string {
  const agent: unknown = ctx && "agent" in ctx ? ctx.agent : undefined;
  if (typeof agent !== "object" || agent === null || !("kind" in agent) || agent.kind !== "sub") return "";
  return "name" in agent ? liveRoleName(agent.name) : "";
}
function isMainAgentCtx(ctx: ExtensionContext): boolean {
  const agent: unknown = ctx && "agent" in ctx ? ctx.agent : undefined;
  return typeof agent === "object" && agent !== null && "kind" in agent && agent.kind === "main";
}
// The configured role OMP last assigned this session's model (a spawn's `@smol`), from its own
// model_change entries. Retry fallbacks and temporary picks record no role, so it survives them.
export function recordedSessionRole(ctx: ExtensionContext): string {
  const manager: unknown = ctx?.sessionManager;
  let branch: unknown;
  try {
    if (typeof manager === "object" && manager !== null && "getBranch" in manager) {
      const getBranch: unknown = manager.getBranch;
      if (typeof getBranch === "function") branch = getBranch.call(manager);
    }
  } catch {
    return "";
  }
  if (!Array.isArray(branch)) return "";
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry: unknown = branch[i];
    if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "model_change") continue;
    const role = "role" in entry && typeof entry.role === "string" ? liveRoleName(entry.role) : "";
    if (role && !UNASSIGNED_MODEL_CHANGE_ROLES.has(role) && !role.startsWith("subagent:")) return role;
  }
  return "";
}
// The agent's own roles, strongest first. Main agent and /tan clones of it: default. Sub-agent:
// the role its spawn recorded, its name, then the role aliases its definition asks for.
function ownRoles(ctx: ExtensionContext, declaredRoles: readonly string[]): string[] {
  if (isMainAgentCtx(ctx)) return ["default"];
  const name = subAgentName(ctx);
  if (!name) return [];
  if (name === TAN_CLONE_NAME) return ["default"];
  return [recordedSessionRole(ctx), name, ...declaredRoles.map(liveRoleName)];
}
// Configured roles for this session, in the order their configs apply. The agent's own roles
// apply whatever model the session runs; any other role applies only where it resolves to the
// session's current model. A model config for the current model outranks all of them
// (exactConfigTarget), so after a fallback the new model's config applies when it has one.
export function matchedConfiguredRoles(
  ctx: ExtensionContext,
  configuredRoles: readonly string[],
  declaredRoles: readonly string[] = [],
): string[] {
  if (!ctx) return [];
  const names = [...new Set(configuredRoles.map(liveRoleName).filter(Boolean))];
  const own = [...new Set(ownRoles(ctx, declaredRoles))].filter((role) => role && names.includes(role));
  const record = liveRoleRecord(ctx);
  const others = names.filter((role) => !own.includes(role) && roleResolvesToCurrent(ctx, role, record));
  return [...own, ...others];
}

export default function plugin(pi: ExtensionAPI) {
  // The injected host namespace exposes discovery; importing the bare SDK at
  // runtime does not resolve in a loaded extension.
  const sdk = (pi as unknown as { pi?: InventoryHost }).pi;
  // Definition role aliases per working directory and agent name, read before a sub-agent's
  // first routing decision so its role survives a fallback or an explicit model.
  const agentRoles = new Map<string, Map<string, string[]>>();
  const rememberAgents = (cwd: string, agents: readonly { name: string; model?: unknown }[] | undefined) => {
    if (agents)
      agentRoles.set(cwd, new Map(agents.map((agent) => [liveRoleName(agent.name), definitionRoles(agent.model)])));
  };
  const host = {
    lookup,
    findScopedSettings,
    getPluginSettings,
    PluginManager,
    presetRoles: assignedRoles,
    async prepareAgentRoles(ctx: ExtensionContext) {
      if (!subAgentName(ctx) || !sdk?.discoverAgents) return;
      rememberAgents(ctx.cwd, (await sdk.discoverAgents(ctx.cwd).catch(() => undefined))?.agents);
    },
    matchedRoles: (ctx: ExtensionContext, configuredRoles: readonly string[]) =>
      matchedConfiguredRoles(ctx, configuredRoles, agentRoles.get(ctx?.cwd)?.get(subAgentName(ctx)) ?? []),
    async routingInventory(ctx: ExtensionContext, rules: readonly ModelRule[]) {
      const agents = await sdk?.discoverAgents?.(ctx.cwd).catch(() => undefined);
      rememberAgents(ctx.cwd, agents?.agents);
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
    host,
    nativeAdapter: () => createNativeAdapter({ loadHost: async () => handles }),
    checkUpdate: (opts) => checkForUpdate(opts),
  });
}
