import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
export const DEFAULT_PROFILE_PATH = join(homedir(), ".omp", "agent", "freehand-profile.json");
// `getAgentDir` is OMP's own resolver (pi-utils dirs), passed in by the plugin
// entry through a static import that OMP maps to its live module.
export async function resolveProfilePath(
  getAgentDir?: () => unknown,
): Promise<{ path: string | null; source: string }> {
  try {
    if (typeof getAgentDir === "function") {
      const dir = getAgentDir();
      if (typeof dir === "string" && isAbsolute(dir))
        return { path: join(dir, "freehand-profile.json"), source: "native-agent-dir" };
    }
  } catch {
    /* resolver unavailable in this host */
  }
  const profile = (process.env.OMP_PROFILE ?? process.env.PI_PROFILE ?? "").trim();
  if (
    (profile && profile !== "default") ||
    process.argv.some((a) => a === "--profile" || a.startsWith("--profile=")) ||
    process.env.PI_CONFIG_DIR ||
    process.env.XDG_DATA_HOME ||
    process.env.XDG_STATE_HOME
  )
    return { path: null, source: "native-agent-dir-unavailable-nondefault-scope" };
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (dir)
    return isAbsolute(dir)
      ? { path: join(dir, "freehand-profile.json"), source: "explicit-agent-dir" }
      : { path: null, source: "invalid-agent-dir" };
  return { path: DEFAULT_PROFILE_PATH, source: "default-legacy-dir" };
}
export function uiAvailable(ctx: any) {
  return ctx?.hasUI === true && !!ctx.ui;
}
export function compatibility(pi: any, ctx: any) {
  return {
    core:
      typeof pi?.registerTool === "function" &&
      typeof pi?.getActiveTools === "function" &&
      typeof pi?.setActiveTools === "function",
    mainAgent: ctx?.agent?.kind === "main",
    nativeUI: uiAvailable(ctx),
    notify: uiAvailable(ctx) && typeof ctx.ui.notify === "function",
    waitForIdle: typeof ctx?.waitForIdle === "function",
    agentViewEvents: typeof pi?.on === "function",
    select: uiAvailable(ctx) && typeof ctx.ui.select === "function",
    status: uiAvailable(ctx) && typeof ctx.ui.setStatus === "function",
    widget: uiAvailable(ctx) && typeof ctx.ui.setWidget === "function",
    settingsLink: "native-navigation",
    nativeLedger: typeof ctx?.sessionManager?.getUsageStatistics === "function",
    contextEstimate: typeof ctx?.getContextUsage === "function",
    modelQuery: typeof ctx?.models?.list === "function",
  };
}
