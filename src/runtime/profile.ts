import {
  TOOL,
  KEEP,
  OMP_COORDINATION_TOOLS,
  OMP_CHECKPOINT_TOOLS,
  MEMORY_TOOLS,
  isRestricted,
  validateCustomTools,
} from "../common.ts";
import type { Profile, State } from "../common.ts";
import type { BaseRuntime } from "./context.ts";
import { OMP_NOTES_TOOLS } from "./edits.ts";
import { extractMcpServer, isMcpToolRow } from "../mcp-lazy.ts";

const EXTERNAL_SOURCES = new Set(["mcp", "extension", "sdk"]);

type RegistryInfo = { names: Set<string>; external: Set<string>; mcp: Map<string, string> };

function lazyMcpActive(s: State, profile: Profile, toolsWithEval?: readonly string[]): boolean {
  if (profile === "off" || profile === "custom" || s.contextAccess === "file") return false;
  if (s.mcpMode === "strict") return true;
  if (s.mcpMode === "lazy") return !(s.ompEvalNamespaces === true && (toolsWithEval ?? s.original).includes("eval"));
  return false;
}

export interface ToolProfile {
  apply(s: State, profile: Profile, requestedCustom?: string[]): Promise<void>;
  syncBaseline(s: State): string[];
}

export function createToolProfile(R: BaseRuntime): ToolProfile {
  const pi = R.pi;
  function registryInfo(): RegistryInfo | undefined {
    try {
      const rows = pi.getAllTools();
      if (!Array.isArray(rows)) return undefined;
      const names = new Set<string>(),
        external = new Set<string>(),
        mcp = new Map<string, string>();
      for (const row of rows) {
        if (typeof row?.name !== "string") continue;
        names.add(row.name);
        if (isMcpToolRow(row)) mcp.set(row.name, extractMcpServer(row));
        const info = row.sourceInfo;
        const source = info && typeof info === "object" && "source" in info ? info.source : undefined;
        if (typeof source === "string" && EXTERNAL_SOURCES.has(source)) external.add(row.name);
      }
      return { names, external, mcp };
    } catch {
      return undefined;
    }
  }
  // The native baseline is OMP's own active selection, captured before
  // Freehand filters anything. While a restricted profile is active the host's
  // active list is our filtered selection, so sync against it by diffing with
  // the last selection we applied (s.appliedTools, plus any live dynamic-grant
  // additions, which are ours):
  // - active tools we did not apply are OMP-side additions (late MCP /
  //   extension / SDK registration that OMP selected). External ones join the
  //   baseline; registered-only or OMP-deselected tools never do.
  // - applied tools missing from the active list were deselected or
  //   disconnected by OMP and leave the baseline.
  // - baseline tools missing from the live registry are disconnected and are
  //   removed outright.
  // Tools Freehand itself hides under hybrid/bash/custom are in neither diff
  // and stay in the baseline, so switching profiles or toggling them in the
  // custom menu in this session keeps working.
  function syncBaseline(s: State, active: string[], reg: RegistryInfo | undefined): string[] {
    let base: string[];
    const lazyNow = lazyMcpActive(s, s.profile, [...s.original, ...active]);
    // Transitioning back from lazy (mcpMode flipped/cleared before apply):
    // tools Freehand withheld are in s.original + the registry but absent
    // from the last applied selection. Preserve them so apply can restore
    // the full baseline instead of treating the withheld selection as native.
    const withheldMcp =
      !lazyNow && s.lazyMcpEnabled === undefined && s.appliedTools && reg
        ? [...reg.mcp.keys()].filter((t) => s.original.includes(t) && !s.appliedTools!.includes(t))
        : [];
    if (!isRestricted(s.profile) && !lazyNow && !withheldMcp.length && s.lazyMcpEnabled === undefined) {
      base = active.filter((t) => t !== TOOL);
      if (s.profile === "context")
        for (const t of s.original) if (MEMORY_TOOLS.has(t) && !base.includes(t)) base.push(t);
    } else {
      base = s.original.filter((t) => t !== TOOL);
      if (reg && reg.names.size) base = base.filter((t) => reg.names.has(t));
      const activeNow = active.filter((t) => t !== TOOL);
      const unrestricted = !isRestricted(s.profile);
      // Our own dynamic-grant additions count as expected-active and stay in
      // baseline even before the host reflects them. Confirmed lazy-MCP
      // enables are already active, so they belong in expected only: if OMP
      // later deselects them from the active list, they leave the baseline.
      const own = new Set<string>(s.dynamicGrant && !s.dynamicGrant.revoked ? s.dynamicGrant.added : []);
      const enabledMcp = new Set<string>();
      if (lazyNow && reg && s.lazyMcpEnabled?.size)
        for (const [tool, server] of reg.mcp) if (s.lazyMcpEnabled.has(server)) enabledMcp.add(tool);
      if (s.appliedTools) {
        const expected = new Set(s.appliedTools.filter((t) => t !== TOOL));
        for (const t of own) expected.add(t);
        for (const t of enabledMcp) expected.add(t);
        const activeSet = new Set(activeNow);
        base = base.filter((t) => !expected.has(t) || activeSet.has(t) || own.has(t));
        if (reg) {
          for (const t of activeNow)
            if (!base.includes(t) && !own.has(t) && (unrestricted || (!expected.has(t) && reg.external.has(t))))
              base.push(t);
        } else if (unrestricted) {
          for (const t of activeNow) if (!base.includes(t) && !own.has(t)) base.push(t);
        }
      } else if (reg) {
        for (const t of activeNow) if (!base.includes(t) && (unrestricted || reg.external.has(t))) base.push(t);
      } else if (unrestricted) {
        for (const t of activeNow) if (!base.includes(t)) base.push(t);
      }
    }
    s.original = base;
    if (s.customTools) s.customTools = s.customTools.filter((t) => base.includes(t));
    return base;
  }
  async function apply(s: State, profile: Profile, requestedCustom?: string[]) {
    // Keep the full pre-filter native selection across all restricted profiles.
    // Never discover/activate tools that were absent from this baseline.
    const before = pi.getActiveTools();
    const registry = registryInfo();
    const original = syncBaseline(s, before, registry);
    // Each setting owns one thing. Memory exposure decides OMP's memory tools in every
    // profile; OMP's notes-backed context windows keep the tools they need in every
    // profile, so a tool profile never switches off an OMP compaction feature.
    const memory = (t: string) => MEMORY_TOOLS.has(t);
    const keepNotes = s.ompNotes === true && OMP_NOTES_TOOLS.every((t) => original.includes(t));
    // Restricted profiles trim OMP's own built-in tools. MCP servers and other
    // plugins are tools the user installed on purpose, so they stay whenever
    // OMP had them selected. Unknown provenance counts as built-in.
    const external = registry?.external;
    const keepExternal = (t: string) => t !== TOOL && external?.has(t);
    const custom = requestedCustom === undefined ? s.customTools : validateCustomTools(requestedCustom);
    let native = original;
    if (profile === "context" && s.memoryMode === "lean") native = original.filter((t) => !memory(t));
    if (profile === "hybrid")
      native = original.filter((t) => (memory(t) ? s.memoryMode === "native" : KEEP.has(t) || keepExternal(t)));
    if (profile === "bash") {
      const checkpointPair = OMP_CHECKPOINT_TOOLS.every((t) => original.includes(t));
      native = original.filter(
        (t) =>
          t === "bash" ||
          OMP_COORDINATION_TOOLS.has(t) ||
          (checkpointPair && OMP_CHECKPOINT_TOOLS.some((name) => name === t)) ||
          (keepNotes && OMP_NOTES_TOOLS.includes(t)) ||
          keepExternal(t) ||
          (memory(t) && s.memoryMode === "native"),
      );
    }
    if ((profile === "hybrid" || profile === "bash") && !native.includes("bash"))
      throw new Error("Bash is unavailable; refusing restricted Bash-based mode.");
    if (profile === "custom") {
      if (!custom?.length)
        throw new Error("No custom toolset. Use /freehand tools custom <comma-separated exact tool names>.");
      const missing = custom.filter((t) => !original.includes(t));
      if (missing.length)
        throw new Error(`Tools not in the native baseline: ${missing.join(", ")}. Selection unchanged.`);
      native = original.filter(
        (t) => (custom.includes(t) && (!memory(t) || s.memoryMode === "native")) || t === "wait" || t === "yield",
      );
    }
    // Lazy MCP: withhold deferred MCP tools (servers not enabled this
    // session) from every profile. Enabled servers keep their tools.
    // Prune remembered servers to those still in the live registry.
    const lazyActive = lazyMcpActive(s, profile, native);
    let lazyEnabled: Set<string> | undefined;
    if (lazyActive) {
      if (registry) {
        const liveServers = new Set(registry.mcp.values());
        lazyEnabled = new Set(
          s.lazyMcpEnabled ? [...s.lazyMcpEnabled].filter((server) => liveServers.has(server)) : [],
        );
      } else lazyEnabled = s.lazyMcpEnabled ? new Set(s.lazyMcpEnabled) : new Set();
      if (registry?.mcp.size)
        native = native.filter((t) => !(registry.mcp.has(t) && !lazyEnabled!.has(registry.mcp.get(t)!)));
    }
    // contextAccess=file: the transcript file is the only context surface, as in FreeHand.
    const desired = profile === "off" || s.contextAccess === "file" ? native : [...native, TOOL];
    if (before.length !== desired.length || before.some((t, i) => t !== desired[i])) await pi.setActiveTools(desired);
    // Commit our state only after the host accepts the selection.
    s.original = original;
    s.appliedTools = desired.slice();
    s.lazyMcpEnabled = lazyActive ? lazyEnabled : undefined;
    s.customTools = custom;
    s.profile = profile;
    s.dynamicGrant = undefined;
    s.layout = undefined;
    s.ambiguousIds = undefined;
    s.active = [];
    s.assistantRows = undefined;
    s.assistantDiagnostics = undefined;
    s.assistantReplay = undefined;
    s.assistantApplied = 0;
    if (profile === "off") s.assistantGrant = undefined;
    s.cleanupOpportunityOpen = false;
    s.promptReport = undefined;
    s.promptCache = undefined;
  }

  // Native selection only. Never activate a tool absent from the pre-filter
  // baseline or an exact, user-authorized session grant. No invocation wrapper.
  return {
    apply,
    syncBaseline: (s) => syncBaseline(s, pi.getActiveTools(), registryInfo()),
  };
}
