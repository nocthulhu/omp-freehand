// Test-only stand-in for OMP's own `@oh-my-pi/pi-coding-agent/*` modules, which
// only exist inside the host. No scoped settings: native overrides report
// unavailable, matching a host without a settings registry.
const handle = id => ({ id, get: () => undefined, override: () => {} });
export const findScopedSettings = () => undefined;
export const cfgCompactionThresholdPercent = handle("compaction.thresholdPercent");
export const cfgCompactionIdleEnabled = handle("compaction.idleEnabled");
export const cfgCompactionThresholdTokens = handle("compaction.thresholdTokens");
export const cfgCompactionModelThresholdsEnabled = handle("compaction.modelThresholdsEnabled");
export const cfgCompactionModelThresholds = handle("compaction.modelThresholds");
export const cfgCompactionSupersedeReads = handle("compaction.supersedeReads");
export const cfgCompactionDropUseless = handle("compaction.dropUseless");
export const cfgSkillful = handle("skillful");
export const cfgSystemPromptTemplates = handle("systemPromptTemplates");
export const cfgTodoReminders = handle("todo.reminders");
export const cfgTodoMidRunNudges = handle("todo.midRunNudges");
export const cfgToolsIntentTracing = handle("tools.intentTracing");
export const cfgToolsOutputMaxColumns = handle("tools.outputMaxColumns");
export const cfgShellMinimizerEnabled = handle("shellMinimizer.enabled");
export const cfgTtsrEnabled = handle("ttsr.enabled");
export const cfgProvidersCacheWarmingStrategy = handle("providers.cacheWarmingStrategy");
export const resolveLocalRoot = options => `${options.getArtifactsDir()}/local`;
export const lookup = undefined;
export const getPluginSettings = async () => { throw new Error("stub: no native plugin settings"); };
export const PluginManager = undefined;

// Minimal host projection for fake histories (already in branch order).
export function buildSessionContext(branch) {
  const boundary = branch.findLastIndex((entry) => entry.type === "compaction" || entry.type === "reset_boundary");
  const entry = branch[boundary];
  const kept = entry?.type === "compaction"
    ? branch.findIndex((row) => row.id === entry.firstKeptEntryId)
    : -1;
  return { messages: branch.slice(kept >= 0 ? kept : boundary + 1).filter((row) => row.type === "message").map((row) => row.message) };
}
