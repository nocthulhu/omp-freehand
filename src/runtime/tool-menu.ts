import { MEMORY_TOOLS, TOOL, validateCustomTools } from "../common.ts";
import type { State } from "../common.ts";
import { uiAvailable } from "../compat.ts";
import { choose, notifyUI } from "../ui.ts";
import type { BaseRuntime, HookCtx } from "./context.ts";
import type { ToolProfile } from "./profile.ts";

type ToolMenuDeps = Pick<BaseRuntime, "pi"> & Pick<ToolProfile, "apply" | "syncBaseline">;
export const CUSTOM_TOOLS_HEADLESS =
  "Interactive custom-tools checklist needs the OMP UI. Headless syntax: /freehand tools custom <comma-separated exact tool names> (exact names known to OMP; see /freehand tools). Selection unchanged.";

export type CustomToolRow = {
  name: string;
  source: string;
  baseline: boolean;
  selectable: boolean;
  lockedOn: boolean;
  lockedReason?: string;
  staged: boolean;
};

const APPLY = "Apply staged changes";
const SELECT_BASELINE = "Select baseline (OMP selection)";
const CLEAR = "Clear staged selection";
const CANCEL = "Cancel — discard staged changes";

// One row per tool the host registry knows. Only tools in the OMP-selected
// baseline can be toggled; everything else is listed with the policy that
// keeps it off so the checklist never implies a tool can be switched on here.
function customToolRows(pi: ToolMenuDeps["pi"], s: State, staged: ReadonlySet<string>): CustomToolRow[] {
  let rows: Array<{ name: string; [key: string]: unknown }>;
  try {
    const all = pi.getAllTools();
    if (!Array.isArray(all)) return [];
    rows = all;
  } catch {
    return [];
  }
  const active = pi.getActiveTools();
  const baselineNames = new Set(s.original);
  const seen = new Set<string>();
  const out: CustomToolRow[] = [];
  for (const row of rows) {
    if (typeof row?.name !== "string" || seen.has(row.name)) continue;
    seen.add(row.name);
    const info = row.sourceInfo;
    const rawSource = info && typeof info === "object" && "source" in info ? info.source : undefined;
    const source = typeof rawSource === "string" ? rawSource : "unknown";
    const name = row.name;
    const baseline = baselineNames.has(name);
    let selectable = true;
    let lockedOn = false;
    let lockedReason: string | undefined;
    if (name === TOOL) {
      selectable = false;
      lockedOn = active.includes(TOOL);
      lockedReason =
        s.contextAccess === "file"
          ? "Freehand context access is file-only, so freehand_context is not offered"
          : "Freehand-owned tool, controlled by the active profile and context access, not the custom list";
    } else if (!baseline) {
      selectable = false;
      lockedReason = "not in the OMP active selection (registry-only or OMP-disabled); enable it in OMP first";
    } else if (name === "wait" || name === "yield") {
      selectable = false;
      lockedOn = true;
      lockedReason = "locked on in the custom profile (OMP session coordination)";
    } else if (MEMORY_TOOLS.has(name) && s.memoryMode === "lean") {
      selectable = false;
      lockedReason = "suppressed by the independent memory lean policy; use /freehand memory native to allow it";
    }
    out.push({
      name,
      source,
      baseline,
      selectable,
      lockedOn,
      lockedReason,
      staged: lockedOn ? true : selectable && staged.has(name),
    });
  }
  return out;
}

function rowLabel(row: CustomToolRow): string {
  const mark = row.staged ? "[x]" : "[ ]";
  const notes: string[] = [row.baseline ? "OMP selection" : "not in OMP selection"];
  if (row.lockedReason) notes.push(row.lockedReason);
  return `${mark} ${row.name} — ${row.source} — ${notes.join("; ")}`;
}

// Session-only staged checklist over ctx.ui.select: picking a tool toggles its
// staged state, Apply commits through the same profile path as the explicit
// comma list, Cancel/Esc discards. Nothing is written until Apply, and Apply
// re-validates against the live baseline, so tools disconnected mid-menu fail
// safe instead of being activated.
export async function openCustomToolsMenu(
  deps: ToolMenuDeps,
  ctx: HookCtx,
  s: State,
): Promise<"applied" | "cancelled" | "unavailable"> {
  if (!uiAvailable(ctx) || typeof ctx.ui.select !== "function") {
    notifyUI(ctx, CUSTOM_TOOLS_HEADLESS, "warning");
    return "unavailable";
  }
  deps.syncBaseline(s);
  // Start from the selection the user already has: the stored custom list when
  // the custom profile is active, otherwise the current active tools. Staged
  // state is intersected with selectable baseline tools below, so registry-only
  // tools (including MCP tools OMP has not selected) never start switched on.
  const initial = s.profile === "custom" && s.customTools?.length ? s.customTools : deps.pi.getActiveTools();
  const staged = new Set(initial.filter((t) => t !== TOOL));
  for (;;) {
    deps.syncBaseline(s);
    const rows = customToolRows(deps.pi, s, staged);
    if (!rows.length) {
      notifyUI(ctx, "OMP tool registry unavailable; custom toolset unchanged.", "warning");
      return "cancelled";
    }
    for (const row of rows) if (!row.selectable) staged.delete(row.name);
    const byLabel = new Map<string, CustomToolRow>();
    const options = rows.map((row) => {
      const label = rowLabel(row);
      byLabel.set(label, row);
      return label;
    });
    const title =
      `Custom tools — session only · ${staged.size} staged · baseline ${s.original.length}` +
      ` · memory ${s.memoryMode} · freehand_context ${s.contextAccess === "file" ? "off (file access)" : "profile-controlled"}`;
    const applyLabel = `${APPLY} (${staged.size} selected)`;
    const picked = await choose(ctx, title, [applyLabel, CANCEL, SELECT_BASELINE, CLEAR, ...options]);
    if (picked === undefined || picked === CANCEL) {
      notifyUI(ctx, "Custom toolset unchanged (cancelled).", "info");
      return "cancelled";
    }
    if (picked === SELECT_BASELINE) {
      staged.clear();
      for (const row of rows) if (row.selectable && row.baseline) staged.add(row.name);
      continue;
    }
    if (picked === CLEAR) {
      staged.clear();
      continue;
    }
    if (picked === applyLabel) {
      if (!staged.size) {
        notifyUI(
          ctx,
          "All-off custom toolset is not allowed: a custom profile needs at least one tool. Pick tools, select the baseline, or Cancel. Selection unchanged.",
          "warning",
        );
        continue;
      }
      const ordered = rows.filter((row) => row.selectable && staged.has(row.name)).map((row) => row.name);
      try {
        await deps.apply(s, "custom", validateCustomTools(ordered));
        return "applied";
      } catch (e) {
        notifyUI(ctx, `Cannot apply custom toolset: ${String(e)} Staged selection kept.`, "warning");
        continue;
      }
    }
    const row = byLabel.get(picked);
    if (!row) continue;
    if (!row.selectable) {
      notifyUI(ctx, `${row.name}: ${row.lockedReason ?? "not selectable"}`, "info");
      continue;
    }
    if (staged.has(row.name)) staged.delete(row.name);
    else staged.add(row.name);
  }
}
