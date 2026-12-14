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

export function createToolProfile(R: BaseRuntime) {
  const pi = R.pi;
  function externalToolNames(): Set<string> {
    const out = new Set<string>();
    try {
      const rows = pi.getAllTools();
      if (!Array.isArray(rows)) return out;
      for (const row of rows) {
        const source = (row as { sourceInfo?: { source?: unknown } })?.sourceInfo?.source;
        if (typeof row?.name === "string" && (source === "mcp" || source === "extension")) out.add(row.name);
      }
    } catch {
      /* no provenance: trim as before */
    }
    return out;
  }
  async function apply(s: State, profile: Profile, requestedCustom?: string[]) {
    // Keep the full pre-filter native selection across all restricted profiles.
    // Never discover/activate tools that were absent from this baseline.
    const original = isRestricted(s.profile) ? s.original.slice() : pi.getActiveTools().filter((t) => t !== TOOL);
    // Native + Lean also filters tools. Keep the OMP baseline's memory tools so
    // restoring Native memory (or turning off Freehand) can bring them back.
    if (s.profile === "context")
      for (const t of s.original) if (MEMORY_TOOLS.has(t) && !original.includes(t)) original.push(t);
    const custom = requestedCustom === undefined ? s.customTools : validateCustomTools(requestedCustom);
    let native = original;
    // Each setting owns one thing. Memory exposure decides OMP's memory tools in every
    // profile; OMP's notes-backed context windows keep the tools they need in every
    // profile, so a tool profile never switches off an OMP compaction feature.
    const memory = (t: string) => MEMORY_TOOLS.has(t);
    const keepNotes = s.ompNotes === true && OMP_NOTES_TOOLS.every((t) => original.includes(t));
    // Restricted profiles trim OMP's own built-in tools. MCP servers and other
    // plugins are tools the user installed on purpose, so they stay whenever
    // OMP had them selected. Unknown provenance counts as built-in.
    const external = externalToolNames();
    const keepExternal = (t: string) => t !== TOOL && external.has(t);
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
    // contextAccess=file: the transcript file is the only context surface, as in FreeHand.
    const desired = profile === "off" || s.contextAccess === "file" ? native : [...native, TOOL];
    const before = pi.getActiveTools();
    if (before.length !== desired.length || before.some((t, i) => t !== desired[i])) await pi.setActiveTools(desired);
    // Commit our state only after the host accepts the selection.
    s.original = original;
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
  return { apply };
}
