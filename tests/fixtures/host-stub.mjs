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
export const cfgSkillful = handle("skillful");
export const cfgSystemPromptTemplates = handle("systemPromptTemplates");
export const cfgTodoReminders = handle("todo.reminders");
export const resolveLocalRoot = options => `${options.getArtifactsDir()}/local`;
// Behave like a host without these APIs: profile path and plugin settings fall
// back exactly as they did before the entry supplied them.
export const getAgentDir = () => undefined;
export const lookup = undefined;
export const getPluginSettings = async () => { throw new Error("stub: no native plugin settings"); };
export const PluginManager = undefined;
