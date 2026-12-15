import {
  TOOL,
  OMP_COORDINATION_TOOLS,
  OMP_CHECKPOINT_TOOLS,
  MEMORY_TOOLS,
  isRestricted,
  validateCustomTools,
  modelKey,
  effortChoices,
  allowedEfforts,
  normalizeIdSelector,
} from "../common.ts";
import type { State } from "../common.ts";
import type { BaseRuntime, HookCtx } from "./context.ts";
import { OMP_NOTES_TOOLS } from "./edits.ts";
import { groupMcpTools, searchMcpServers } from "../mcp-lazy.ts";
import type { McpCatalogSnapshot, McpMode, McpServerGroup } from "../mcp-lazy.ts";

type McpStatus = {
  mode: McpMode;
  active: boolean;
  query?: string;
  deferred: McpServerGroup[];
  enabled: McpServerGroup[];
  totalServers: number;
  totalTools: number;
  note: string;
};

export function createGrants(R: BaseRuntime) {
  const pi = R.pi;
  // Native selection only. Never activate a tool absent from the pre-filter
  // baseline or an exact, user-authorized session grant. No invocation wrapper.
  function registeredNames(): Set<string> {
    const rows = pi.getAllTools();
    if (!Array.isArray(rows)) throw new Error("Native tool registry unavailable");
    return new Set(rows.filter((t) => typeof t?.name === "string").map((t) => t.name));
  }
  function dynamicStatus(s: State, ctx: HookCtx) {
    const active = pi.getActiveTools(),
      g = s.dynamicGrant;
    let registered: Set<string> | undefined;
    try {
      registered = registeredNames();
    } catch {
      /* fail closed */
    }
    const enabled = !!g && !g.revoked && g.model === modelKey(ctx) && isRestricted(s.profile) && !!registered;
    return {
      enabled,
      model: modelKey(ctx),
      profile: s.profile,
      authorized: enabled ? g!.names : [],
      cleanupPending: !!g?.revoked,
      available: enabled
        ? g!.names.filter((t) => registered!.has(t) && s.original.includes(t) && !active.includes(t))
        : [],
      added: g ? [...g.added].filter((t) => active.includes(t)) : [],
      registryAvailable: !!registered,
      note: "Optional native selection; exact user grant, loaded session/model only. No tool invocation, global settings, approval changes, or automatic polling. Names are OMP enabled-tool names, not guaranteed direct provider schemas.",
    };
  }
  // Read-only discovery of the documented prerequisites for native notes-backed
  // rollover. The native host owns effective settings, safety and scheduling.
  function nativeContextStatus(s: State, ctx: HookCtx) {
    const required = OMP_NOTES_TOOLS;
    const configured = s.ompNotes ?? null;
    let active: string[];
    try {
      const tools = pi.getActiveTools();
      if (!Array.isArray(tools)) throw new Error("selection unavailable");
      active = tools;
    } catch {
      return {
        status: "selection-unknown",
        required,
        selected: null,
        missing: null,
        authorizedInactive: null,
        note: "Native context settings and availability are unknown. No compaction or settings change performed.",
      };
    }
    const selected = required.filter((t) => active.includes(t)),
      missing = required.filter((t) => !active.includes(t));
    let authorizedInactive: string[] | null = null;
    try {
      const d = dynamicStatus(s, ctx);
      if (d.registryAvailable) authorizedInactive = missing.filter((t) => d.available.includes(t));
    } catch {
      /* no authorization inferred */
    }
    return {
      status: missing.length ? "prerequisites-not-selected" : "prerequisites-selected",
      configured,
      required,
      selected,
      missing,
      authorizedInactive,
      note: "OMP needs Notes-backed context windows enabled and all four tools. Freehand preserves the tools in built-in profiles if OMP enabled them. A custom tool list must include them explicitly. Existing OMP notes stay in model context, not in the editable transcript. OMP owns rollover and history recovery.",
    };
  }
  async function revokeDynamic(s: State) {
    const g = s.dynamicGrant;
    if (!g) return;
    if (s.dynamicBusy) throw new Error("Tool selection is busy");
    g.revoked = true; // Deny further model changes even if native cleanup fails.
    s.dynamicBusy = true;
    try {
      const before = pi.getActiveTools();
      const desired = before.filter((t) => !g.added.has(t));
      if (desired.length !== before.length) await pi.setActiveTools(desired);
      const after = pi.getActiveTools();
      if (after.some((t) => g.added.has(t)))
        throw new Error("Host retained a dynamically added tool; check native selection");
      s.dynamicGrant = undefined;
    } finally {
      s.dynamicBusy = false;
    }
  }
  async function activateDynamic(
    s: State,
    ctx: HookCtx,
    params: { id?: string; ids?: string[] },
    signal?: AbortSignal,
  ) {
    if (signal?.aborted) return { changed: false, reason: "Cancelled" };
    const sel = normalizeIdSelector(params.id, params.ids);
    if (!sel.ok) throw new Error("Use id or ids, not both");
    if (sel.kind === "none") return dynamicStatus(s, ctx);
    if (s.dynamicBusy) return { changed: false, reason: "Tool selection is busy" };
    const state = dynamicStatus(s, ctx);
    if (!state.enabled)
      return {
        changed: false,
        reason:
          "Dynamic tool grant is off or unavailable. User may grant exact names via /freehand dynamic allow <names>.",
        ...state,
      };
    const g = s.dynamicGrant!;
    const names = validateCustomTools(sel.kind === "single" ? [sel.id] : sel.ids);
    const available = registeredNames();
    const missing = names.filter((t) => !g.names.includes(t) || !s.original.includes(t) || !available.has(t));
    if (missing.length)
      return {
        changed: false,
        reason: "Not in the current exact user grant and native registry",
        rejected: missing,
        ...state,
      };
    const before = pi.getActiveTools();
    const additions = names.filter((t) => !before.includes(t));
    if (!additions.length) return { changed: false, reason: "Already enabled", ...state };
    if (!before.includes(TOOL))
      return { changed: false, reason: "Freehand is no longer in the native active selection" };
    if (signal?.aborted) return { changed: false, reason: "Cancelled" };
    s.dynamicBusy = true;
    try {
      let failed = false;
      try {
        await pi.setActiveTools([...before, ...additions]);
      } catch {
        failed = true;
      }
      const after = pi.getActiveTools();
      // Record actual additions even if host throws after partial application.
      for (const t of additions) if (after.includes(t)) g.added.add(t);
      const effective = additions.filter((t) => after.includes(t));
      const lost = before.filter((t) => !after.includes(t));
      return {
        changed: effective.length > 0,
        requested: names,
        enabledNow: effective,
        missing: additions.filter((t) => !after.includes(t)),
        lostPrevious: lost,
        status:
          failed || lost.length || effective.length !== additions.length
            ? "host-partial-or-rejected"
            : "native-selection-updated",
        ...dynamicStatus(s, ctx),
        next: "Use native tool inventory/commands if exposed by the host on subsequent requests. No direct execution by Freehand.",
      };
    } finally {
      s.dynamicBusy = false;
    }
  }
  function ompSessionTools(names: readonly string[]) {
    const selected = new Set(names);
    return {
      coordination: [...OMP_COORDINATION_TOOLS].filter((t) => selected.has(t)),
      investigation: OMP_CHECKPOINT_TOOLS.filter((t) => selected.has(t)),
      context: ["context_notes", "new_context"].filter((t) => selected.has(t)),
    };
  }
  function toolStatus(s: State) {
    const active = pi.getActiveTools();
    let knownTools: string[] | null = null;
    try {
      const rows = pi.getAllTools();
      if (Array.isArray(rows))
        knownTools = [...new Set(rows.filter((t) => typeof t?.name === "string").map((t) => t.name))];
    } catch {
      knownTools = null;
    }
    return {
      profile: s.profile,
      baseline: s.original,
      active,
      knownTools,
      customTools: s.customTools ?? null,
      memoryMode: s.memoryMode,
      contextAccess: s.contextAccess ?? null,
      ompSessionTools: ompSessionTools(active),
      customMenu:
        "Interactive: /freehand tools custom opens a session-only on/off checklist in the UI (staged Apply/Cancel). Headless: /freehand tools custom <comma-separated exact tool names>.",
      scope:
        "Bash replaces ordinary file tools, not live OMP session capabilities. Custom keeps an explicit native tool list. The host still controls permissions and direct versus discoverable exposure.",
    };
  }

  function memoryStatus(s: State) {
    return {
      mode: s.memoryMode,
      profile: s.profile,
      baseline: s.original.filter((t) => MEMORY_TOOLS.has(t)),
      active: pi.getActiveTools().filter((t) => MEMORY_TOOLS.has(t)),
      scope:
        "Active-agent top-level tool selection only; applies to native, hybrid and bash tool access; custom lists only retain explicitly selected memory tools. Native mounted commands are separate. No backend, retention, scoping or permission settings are changed.",
    };
  }

  function effortStatus(s: State, ctx: HookCtx) {
    const model = modelKey(ctx);
    if (s.effortGrant && s.effortGrant.modelKey !== model) s.effortGrant = undefined;
    const current = pi.getThinkingLevel() ?? null;
    const advertised = effortChoices(ctx);
    const ceiling = s.effortGrant?.ceiling ?? null;
    const allowed = s.effortGrant ? allowedEfforts(ctx, s.effortGrant.ceiling) : [];
    return {
      model,
      current,
      enabled: !!s.effortGrant && s.profile !== "off",
      ceiling,
      advertised,
      allowed,
      scope:
        "Effective session effort reported by OMP, not a provider wire measurement. Manual changes remain available. No automatic effort changes or global default writes.",
    };
  }
  function mcpStatus(s: State, queryRaw?: unknown): McpStatus {
    const query = typeof queryRaw === "string" ? queryRaw.trim() : "";
    let allTools: unknown[] | undefined;
    let activeTools: unknown[] | undefined;
    try {
      const rows = pi.getAllTools();
      if (!Array.isArray(rows)) throw new Error("Native tool registry unavailable");
      allTools = rows;
    } catch {
      /* fail closed below */
    }
    try {
      const rows = pi.getActiveTools();
      if (!Array.isArray(rows)) throw new Error("Native tool selection unavailable");
      activeTools = rows;
    } catch {
      /* fail closed below */
    }
    const hasEval = (activeTools?.includes("eval") ?? false) || s.original.includes("eval");
    const evalNamespacesBypass =
      s.mcpMode === "lazy" &&
      s.ompEvalNamespaces === true &&
      hasEval &&
      s.profile !== "off" &&
      s.profile !== "custom" &&
      s.contextAccess !== "file";
    const active =
      (s.mcpMode === "strict" || (s.mcpMode === "lazy" && !evalNamespacesBypass)) &&
      s.profile !== "off" &&
      s.profile !== "custom" &&
      s.contextAccess !== "file";
    if (!allTools || !activeTools)
      return {
        mode: s.mcpMode,
        active,
        ...(query ? { query } : {}),
        deferred: [],
        enabled: [],
        totalServers: 0,
        totalTools: 0,
        note: "MCP catalog unavailable (native registry or selection unreadable); showing no servers. Lazy MCP state unchanged.",
      };
    const snap = groupMcpTools(allTools, s.original, activeTools as string[]);
    const deferred = query ? searchMcpServers(snap.deferred, query) : snap.deferred;
    const enabled = query ? searchMcpServers(snap.enabled, query) : snap.enabled;
    return {
      mode: s.mcpMode,
      active,
      ...(query ? { query } : {}),
      deferred,
      enabled,
      totalServers: snap.servers.size,
      totalTools: snap.allMcpTools.size,
      note: active
        ? 'Lazy MCP loading active: deferred servers are in the native baseline but withheld from the active selection until enabled for this session (action=mcp, ids=["<server>"]).'
        : evalNamespacesBypass
          ? "OMP mcp.evalNamespaces is active with eval enabled; MCP tools are already off the top-level schema. Use mcpMode=strict to withhold MCP servers from eval namespaces too."
          : "Lazy MCP loading is off or unavailable for this session; listed servers reflect the current native active selection.",
    };
  }
  async function enableMcpServers(
    s: State,
    params: { id?: string; ids?: string[] },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) return { changed: false, reason: "Cancelled" };
    const sel = normalizeIdSelector(params.id, params.ids);
    if (!sel.ok) throw new Error("Use id or ids, not both");
    if (sel.kind === "none") throw new Error("MCP servers must be 1-32 exact server names");
    const raw: unknown[] = sel.kind === "single" ? [sel.id] : sel.ids;
    const requested: string[] = [];
    for (const value of raw) {
      if (typeof value !== "string" || !value.trim()) throw new Error("MCP servers must be 1-32 exact server names");
      const name = value.trim();
      if (!requested.includes(name)) requested.push(name);
    }
    if (requested.length > 32) throw new Error("MCP servers must be 1-32 exact server names");
    if (s.dynamicBusy) return { changed: false, reason: "Tool selection is busy" };
    let before: string[];
    let snap: McpCatalogSnapshot;
    try {
      const rows = pi.getAllTools();
      if (!Array.isArray(rows)) throw new Error("Native tool registry unavailable");
      const activeRows = pi.getActiveTools();
      if (!Array.isArray(activeRows)) throw new Error("Native tool selection unavailable");
      before = activeRows as string[];
      snap = groupMcpTools(rows, s.original, before);
    } catch {
      return { changed: false, reason: "Native tool registry unavailable", ...mcpStatus(s) };
    }
    const hasEval = before.includes("eval") || s.original.includes("eval");
    const evalNamespacesBypass =
      s.mcpMode === "lazy" &&
      s.ompEvalNamespaces === true &&
      hasEval &&
      s.profile !== "off" &&
      s.profile !== "custom" &&
      s.contextAccess !== "file";
    if (evalNamespacesBypass)
      return {
        changed: false,
        reason:
          "OMP mcp.evalNamespaces is active with eval enabled; MCP tools are already available as eval namespaces. Use mcpMode=strict to gate servers.",
        ...mcpStatus(s),
      };
    if (
      (s.mcpMode !== "lazy" && s.mcpMode !== "strict") ||
      s.profile === "off" ||
      s.profile === "custom" ||
      s.contextAccess === "file"
    )
      return {
        changed: false,
        reason: "Lazy MCP loading is off or unavailable for this session.",
        ...mcpStatus(s),
      };
    const missing = requested.filter((server) => !snap.servers.has(server));
    if (missing.length)
      return {
        changed: false,
        reason: "Unknown or unauthorized MCP server name(s)",
        rejected: missing,
        ...mcpStatus(s),
      };
    const additions = requested.flatMap((server) =>
      (snap.servers.get(server)?.tools ?? []).filter((t) => s.original.includes(t) && !before.includes(t)),
    );
    if (!before.includes(TOOL))
      return { changed: false, reason: "Freehand is no longer in the native active selection" };
    if (signal?.aborted) return { changed: false, reason: "Cancelled" };
    // Remember the requested servers even when every tool is already active
    // (e.g. the host selected them despite lazy mode), so a later profile
    // apply does not withhold them again.
    s.lazyMcpEnabled ??= new Set();
    for (const server of requested) s.lazyMcpEnabled.add(server);
    if (!additions.length)
      return { changed: false, reason: "Already enabled", enabledServers: requested, ...mcpStatus(s) };
    s.dynamicBusy = true;
    try {
      let failed = false;
      try {
        await pi.setActiveTools([...before, ...additions]);
      } catch {
        failed = true;
      }
      let after: string[] = [];
      try {
        const rows = pi.getActiveTools();
        if (Array.isArray(rows)) after = rows as string[];
        else failed = true;
      } catch {
        failed = true;
      }
      const added = additions.filter((t) => after.includes(t));
      if (added.length !== additions.length) failed = true;
      // Only servers whose full tool set is confirmed active stay marked
      // enabled; a rejected/partial activation must not be remembered.
      const enabledServers = requested.filter((server) => {
        const tools = snap.servers.get(server)?.tools ?? [];
        return tools.length > 0 && tools.every((t) => after.includes(t));
      });
      for (const server of requested) if (!enabledServers.includes(server)) s.lazyMcpEnabled!.delete(server);
      return {
        changed: added.length > 0,
        enabledServers,
        addedTools: added,
        ...(failed ? { warning: "Host rejected or partially applied MCP activation" } : {}),
        ...mcpStatus(s),
      };
    } finally {
      s.dynamicBusy = false;
    }
  }
  return {
    registeredNames,
    dynamicStatus,
    nativeContextStatus,
    revokeDynamic,
    activateDynamic,
    ompSessionTools,
    toolStatus,
    memoryStatus,
    effortStatus,
    mcpStatus,
    enableMcpServers,
  };
}
