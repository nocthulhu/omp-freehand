import type { PresetTarget } from "./settings.ts";
import { readFileSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type {
  SettingsSnapshot,
  UiPreferences,
  CueMode,
  ContextAccess,
  TranscriptScope,
  CompactionMode,
  RemindersMode,
  TtsrMode,
  IntentTracingMode,
  BashOutputMode,
  AutoPruneMode,
  MeterStyle,
  EditTiming,
} from "./settings.ts";
import { DEFAULT_PROFILE_PATH } from "./compat.ts";
import type { PromptCache } from "./perf.ts";
import { atomicWriteFileSync, parseJsonBom } from "./fs-utils.ts";

// The plugin layers over OMP; OMP retains native authority.
// No global settings, provider permissions, or compaction policy are changed.
export const TOOL = "freehand_context";
// Explicit startup opt-in only. Native OMP controls how discoverable tools are
// surfaced (direct schema, mounted command, etc.); selection is unchanged.

export const ENTRY = "local.omp-freehand.context-edit.v1"; // compatible with v1 edits
// These use the live OMP session, not the shell. Keep only tools already selected by OMP.
export const OMP_COORDINATION_TOOLS = new Set(["task", "wait", "yield"]);
export const OMP_CHECKPOINT_TOOLS = ["checkpoint", "rewind"] as const;
export const KEEP = new Set([
  "bash",
  "task",
  "wait",
  "yield",
  "write",
  "out",
  "read",
  "grep",
  "context_notes",
  "new_context",
  "checkpoint",
  "rewind",
]);
// Preserve only native memory tools that were already in the session selection.
// This is exposure, not permission, backend configuration, or a memory policy.
export const MEMORY_TOOLS = new Set(["recall", "retain", "reflect", "memory_edit", "learn", "manage_skill"]);
export type MemoryMode = "lean" | "native";
export type Profile = "off" | "context" | "hybrid" | "bash" | "custom";
export const isRestricted = (profile: Profile) => profile === "hybrid" || profile === "bash" || profile === "custom";
export function validateCustomTools(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 64 ||
    value.some((t) => typeof t !== "string" || !t.length || t.length > 160 || /[\s,\x00-\x1f]/.test(t) || t === TOOL)
  )
    throw new Error(
      "Custom tools must be 1–64 exact native tool names (no wildcards, whitespace or Freehand tool name).",
    );
  if (value.some((t) => /[?*]/.test(t)))
    throw new Error("Wildcards are not supported; choose exact native tool names.");
  return [...new Set(value as string[])];
}
export type Edit = { id: string; replacement: string | null };
export type Result = {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: unknown[];
  details?: unknown;
};
export type Sample = {
  quality: "reported" | "partial" | "zero-or-unreported" | "missing";
  turn: number | undefined;
  at: number;
  provider: string | null;
  model: string | null;
  usage: {
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    reportedCostUSD: number | null;
  } | null;
};
export type SkillRow = { name: string; description: string };
export type PromptMode = "normal" | "minimal" | "freehand" | "descriptive" | "raw";
export type TacticsReport = {
  mode: PromptMode | "native-minimal";
  status: string;
  sections: string[];
  savedChars: number;
  diagnostics?: {
    boundary: string;
    skippedNativeBlocks: number;
    matchedLines: number;
    blockedSection?: string;
    blockedTag?: string;
    line?: number;
    rewrittenCriticalBlocks?: number;
    projectFooter?: string;
    rawMatchedLines?: number;
  };
};
export type AssistantReplay = {
  status: string;
  fullVisibleTextBytes?: number;
  changedSuffixTextBytes?: number | null;
  nativeLimitBytes?: number;
  earliestChangedMessageIndex?: number | null;
  fullReplayMayExceedLimit?: boolean;
  note?: string;
};
export type PromptReport = {
  tactics?: TacticsReport;
  mode: "full" | "catalog";
  status: string;
  skills: number;
  originalChars: number;
  preparedChars: number;
  savedChars: number;
  diagnostics?: {
    registrySize: number;
    xmlOpen: number;
    xmlClose: number;
    markdownAnchors: number;
    matchedRows: number;
    format: string;
  };
};
export const BATCH_ENTRY = "local.omp-freehand.context-batch.v1";
export const MAX_TRANSCRIPT_BYTES = 1024 * 1024;
export const MAX_TRANSCRIPT_ROWS = 25;
export type TranscriptRow = { id: string; tool: string; rawHash: string; visibleHash: string; text: string | null };
export type TranscriptWorkspace = {
  dir: string;
  path: string;
  revision: string;
  rows: Map<string, { tool: string; rawHash: string; visibleHash: string }>;
};
export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export type EffortGrant = { modelKey: string; ceiling: Effort };
export const isEffort = (value: unknown): value is Effort =>
  typeof value === "string" && (EFFORTS as readonly string[]).includes(value);
export const modelKey = (ctx: any): string | null =>
  typeof ctx.model?.provider === "string" &&
  ctx.model.provider.length > 0 &&
  typeof ctx.model?.id === "string" &&
  ctx.model.id.length > 0
    ? `${ctx.model.provider}/${ctx.model.id}`
    : null;
export function effortChoices(ctx: any): Effort[] {
  const advertised = ctx.model?.thinking?.efforts;
  return Array.isArray(advertised) ? EFFORTS.filter((e) => advertised.includes(e)) : [];
}
export function allowedEfforts(ctx: any, ceiling: Effort | null | undefined): Effort[] {
  if (!ceiling) return [];
  const at = EFFORTS.indexOf(ceiling);
  return effortChoices(ctx).filter((e) => EFFORTS.indexOf(e) <= at);
}
// One eligibility rule for granting or restoring an effort ceiling: a known
// model, a concrete current level, and at least one advertised effort at or
// under the ceiling.
export function effortCeilingEligible(ctx: any, ceiling: Effort, current: unknown): boolean {
  return modelKey(ctx) !== null && isEffort(current) && allowedEfforts(ctx, ceiling).length > 0;
}
export type ContextLayout = { messageCount: number; positions: Map<string, number[]> };
export type AssistantRow = {
  id: string;
  fingerprint: string;
  activeFingerprint?: string;
  text: string;
  index: number;
  blockIndex: number;
};
export type DynamicGrant = { model: string; names: string[]; added: Set<string>; revoked?: boolean };
export type InterventionEvent = "ttsr_triggered" | "todo_reminder" | "auto_compaction_start" | "auto_retry_start";
export type State = {
  ompNotes?: boolean;
  preset?: string;
  presetLabel?: string;
  presetSource?: PresetTarget["source"];
  presetRule?: string;
  profileLocation?: { path: string | null; source: string };
  nativeSettings?: SettingsSnapshot;
  uiPrefs?: UiPreferences;
  uiStatusKnown?: boolean;
  uiStatus?: string;
  lastUiPulse?: number;
  coldCachePending?: boolean;
  cleanupOpportunityOpen?: boolean;
  lastAlertKey?: string;
  editedIds?: Set<string>;
  promptCache?: PromptCache;
  perf?: {
    promptHits: number;
    promptMisses: number;
    promptBypasses: number;
    contextScans: number;
    contextMessages: number;
    branchEntries: number;
    actions?: Record<string, number>;
    lastAction?: string;
    lastActionTurn?: number;
    missedOpportunities?: number;
    peakReclaimableChars?: number;
    peakContextPercent?: number;
  };
  interventionCounts?: Partial<Record<InterventionEvent, number>>;
  dynamicGrant?: DynamicGrant;
  dynamicBusy?: boolean;
  assistantGrant?: string;
  assistantRows?: AssistantRow[];
  assistantReplay?: AssistantReplay;
  assistantDiagnostics?: Record<string, number>;
  assistantApplied?: number;
  assistantRecovery?: string;
  editsPaused?: boolean;
  ambiguousIds?: Set<string>;
  layout?: ContextLayout;
  lastModel?: string | null;
  savedScope?: SavedProfile;
  customTools?: string[];
  memoryMode: MemoryMode;
  effortGrant?: EffortGrant;
  promptMode: PromptMode;
  transcript?: TranscriptWorkspace;
  transcriptBusy?: boolean;
  skillMode: "full" | "catalog" | "off";
  catalog: SkillRow[];
  promptReport?: PromptReport;
  profile: Profile;
  original: string[];
  active: Result[];
  started: number;
  samples: Sample[];
  observedTurns: number;
  autoTelemetry: boolean;
  telemetryPrepared: number;
  lastFooter?: { turnCount: number; text: string };
  cues?: CueMode;
  meter?: boolean;
  meterStyle?: MeterStyle;
  editTiming?: EditTiming;
  contextAccess?: ContextAccess;
  transcriptScope?: TranscriptScope;
  compactionMode?: CompactionMode;
  compactionReserve?: number;
  promptProjectContext?: boolean;
  reminders?: RemindersMode;
  ttsr?: TtsrMode;
  intentTracing?: IntentTracingMode;
  bashOutput?: BashOutputMode;
  autoPrune?: AutoPruneMode;
  nativeStatus?: {
    available: boolean;
    reason?: string;
    applied: string[];
    cleared: string[];
    compaction?: {
      mode: "last-resort" | "freehand";
      window: number | null;
      thresholdTokens: number | null;
      fallback: boolean;
      note?: string;
    };
  };
  promptTemplate?: { pattern: string; path: string } | null;
  promptTemplateReason?: string;
};
// Explicit user-saved preferences only. Never save history, credentials,
// context text, or usage. No changes to the OMP configuration file.

export type SavedProfile = {
  version: 1;
  profile: Profile;
  memoryMode: MemoryMode;
  promptMode: PromptMode;
  skillMode: "full" | "catalog" | "off";
  autoTelemetry: boolean;
  effortGrant: EffortGrant | null;
  onlyModel?: string;
  customTools?: string[];
  modelProfiles?: SavedProfile[];
  cues?: CueMode;
  meter?: boolean;
  meterStyle?: MeterStyle;
  editTiming?: EditTiming;
  contextAccess?: ContextAccess;
  transcriptScope?: TranscriptScope;
  compactionMode?: CompactionMode;
  compactionReserve?: number;
  promptProjectContext?: boolean;
  reminders?: RemindersMode;
  ttsr?: TtsrMode;
  intentTracing?: IntentTracingMode;
  bashOutput?: BashOutputMode;
  autoPrune?: AutoPruneMode;
};
export function validateProfile(value: unknown, nested = false): SavedProfile {
  const p = value as Partial<SavedProfile> | null;
  if (
    !p ||
    p.version !== 1 ||
    !(["off", "context", "hybrid", "bash", "custom"] as unknown[]).includes(p.profile) ||
    !(["lean", "native"] as unknown[]).includes(p.memoryMode) ||
    !(["normal", "minimal", "freehand", "descriptive", "raw"] as unknown[]).includes(p.promptMode) ||
    !(["full", "catalog", "off"] as unknown[]).includes(p.skillMode) ||
    typeof p.autoTelemetry !== "boolean"
  )
    throw new Error("Invalid or unsupported Freehand profile format");
  if (p.cues !== undefined && p.cues !== "on" && p.cues !== "off") throw new Error("Invalid saved cue mode");
  if (p.meter !== undefined && typeof p.meter !== "boolean") throw new Error("Invalid saved meter flag");
  if (p.contextAccess !== undefined && !(["tool", "file", "both"] as unknown[]).includes(p.contextAccess))
    throw new Error("Invalid saved context access");
  if (
    p.compactionMode !== undefined &&
    !(["native", "last-resort", "freehand"] as unknown[]).includes(p.compactionMode)
  )
    throw new Error("Invalid saved compaction mode");
  if (
    p.compactionReserve !== undefined &&
    (typeof p.compactionReserve !== "number" ||
      !Number.isInteger(p.compactionReserve) ||
      p.compactionReserve < 50 ||
      p.compactionReserve > 99)
  )
    throw new Error("Invalid saved compaction reserve");
  if (p.promptProjectContext !== undefined && typeof p.promptProjectContext !== "boolean")
    throw new Error("Invalid saved project-context flag");
  if (p.reminders !== undefined && p.reminders !== "native" && p.reminders !== "off")
    throw new Error("Invalid saved reminders mode");
  if (p.ttsr !== undefined && p.ttsr !== "native" && p.ttsr !== "off") throw new Error("Invalid saved TTSR mode");
  if (p.intentTracing !== undefined && p.intentTracing !== "native" && p.intentTracing !== "off")
    throw new Error("Invalid saved intent-tracing mode");
  if (p.bashOutput !== undefined && p.bashOutput !== "native" && p.bashOutput !== "raw")
    throw new Error("Invalid saved bash-output mode");
  if (p.autoPrune !== undefined && p.autoPrune !== "native" && p.autoPrune !== "off")
    throw new Error("Invalid saved auto-prune mode");
  if (p.meterStyle !== undefined && p.meterStyle !== "freehand" && p.meterStyle !== "percent")
    throw new Error("Invalid saved meter style");
  if (p.editTiming !== undefined && p.editTiming !== "immediate" && p.editTiming !== "cache-aware")
    throw new Error("Invalid saved edit timing");
  const grant = p.effortGrant;
  if (
    grant !== null &&
    (!grant ||
      typeof grant.modelKey !== "string" ||
      !grant.modelKey.includes("/") ||
      grant.modelKey.length > 300 ||
      !isEffort(grant.ceiling))
  )
    throw new Error("Invalid saved effort permission");
  if (
    p.onlyModel !== undefined &&
    (typeof p.onlyModel !== "string" || !p.onlyModel.includes("/") || p.onlyModel.length > 300 || !p.onlyModel.trim())
  )
    throw new Error("Invalid saved model scope");
  const customTools = p.customTools === undefined ? undefined : validateCustomTools(p.customTools);
  if (p.profile === "custom" && !customTools) throw new Error("Custom toolset missing exact tool names");
  let modelProfiles: SavedProfile[] | undefined;
  if (p.modelProfiles !== undefined) {
    if (nested || !p.onlyModel || !Array.isArray(p.modelProfiles) || p.modelProfiles.length > 15)
      throw new Error("Invalid model profile collection");
    modelProfiles = p.modelProfiles.map((row) => validateProfile(row, true));
    const keys = [p.onlyModel, ...modelProfiles.map((row) => row.onlyModel)];
    if (keys.some((key) => !key) || new Set(keys).size !== keys.length)
      throw new Error("Model profiles require unique exact model IDs");
  }
  return {
    version: 1,
    profile: p.profile!,
    memoryMode: p.memoryMode!,
    promptMode: p.promptMode!,
    skillMode: p.skillMode!,
    autoTelemetry: p.autoTelemetry,
    effortGrant: grant === null || p.profile === "off" ? null : { modelKey: grant!.modelKey, ceiling: grant!.ceiling },
    ...(p.onlyModel !== undefined ? { onlyModel: p.onlyModel } : {}),
    ...(customTools ? { customTools } : {}),
    ...(modelProfiles?.length ? { modelProfiles } : {}),
    ...(p.cues !== undefined ? { cues: p.cues } : {}),
    ...(p.meter !== undefined ? { meter: p.meter } : {}),
    ...(p.meterStyle !== undefined ? { meterStyle: p.meterStyle } : {}),
    ...(p.editTiming !== undefined ? { editTiming: p.editTiming } : {}),
    ...(p.contextAccess !== undefined ? { contextAccess: p.contextAccess } : {}),
    ...(p.transcriptScope !== undefined ? { transcriptScope: p.transcriptScope } : {}),
    ...(p.compactionMode !== undefined ? { compactionMode: p.compactionMode } : {}),
    ...(p.compactionReserve !== undefined ? { compactionReserve: p.compactionReserve } : {}),
    ...(p.promptProjectContext !== undefined ? { promptProjectContext: p.promptProjectContext } : {}),
    ...(p.reminders !== undefined ? { reminders: p.reminders } : {}),
    ...(p.ttsr !== undefined ? { ttsr: p.ttsr } : {}),
    ...(p.intentTracing !== undefined ? { intentTracing: p.intentTracing } : {}),
    ...(p.bashOutput !== undefined ? { bashOutput: p.bashOutput } : {}),
    ...(p.autoPrune !== undefined ? { autoPrune: p.autoPrune } : {}),
  };
}
export function readProfile(profilePath: string | null = DEFAULT_PROFILE_PATH): SavedProfile | null {
  if (!profilePath) return null;
  let stat;
  try {
    stat = lstatSync(profilePath);
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536)
    throw new Error("Expected a regular Freehand profile file under 64 KiB");
  const raw = readFileSync(profilePath, "utf8");
  if (Buffer.byteLength(raw, "utf8") > 65536) throw new Error("Freehand profile too large");
  return validateProfile(parseJsonBom(raw));
}
export function saveProfile(p: SavedProfile, profilePath: string | null = DEFAULT_PROFILE_PATH) {
  if (!profilePath)
    throw new Error("Scoped native agent directory unavailable; refusing to write a different profile.");
  const checked = validateProfile(p);
  const payload = JSON.stringify(checked, null, 2) + "\n";
  if (Buffer.byteLength(payload, "utf8") > 65536) throw new Error("Freehand profile too large");
  mkdirSync(dirname(profilePath), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(profilePath, payload, { tempPrefix: ".freehand-profile-" });
}
export const finite = (n: unknown): number | null => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null);
export function normalizeUsage(u: Record<string, any> | undefined): Pick<Sample, "quality" | "usage"> {
  if (!u) return { quality: "missing", usage: null };
  const usage = {
    input: finite(u.input),
    output: finite(u.output),
    cacheRead: finite(u.cacheRead),
    cacheWrite: finite(u.cacheWrite),
    reportedCostUSD: finite(u.cost?.total),
  };
  const tokenFields = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  if (tokenFields.every((v) => v === null)) return { quality: "missing", usage };
  if (
    tokenFields.every((v) => v === null || v === 0) &&
    (usage.reportedCostUSD === null || usage.reportedCostUSD === 0)
  ) {
    // A zero-filled provider response is not evidence of free inference.
    return {
      quality: "zero-or-unreported",
      usage: { input: null, output: null, cacheRead: null, cacheWrite: null, reportedCostUSD: null },
    };
  }
  return { quality: Object.values(usage).some((v) => v === null) ? "partial" : "reported", usage };
}
export function sampleTurn(event: { turnIndex: number | undefined; message: unknown }): Sample {
  const m = event.message as
    { role?: string; provider?: string; model?: string; usage?: Record<string, any> } | undefined;
  return {
    turn: event.turnIndex,
    at: Date.now(),
    provider: typeof m?.provider === "string" ? m.provider : null,
    model: typeof m?.model === "string" ? m.model : null,
    ...normalizeUsage(m?.role === "assistant" ? m.usage : undefined),
  };
}
export function liveReport(s: State) {
  return {
    observedTurnsSinceReset: s.observedTurns,
    latest: s.samples.at(-1) ?? null,
    recent: s.samples.slice(-8),
    telemetry: {
      mode: s.uiPrefs?.uiTelemetry ? "ui" : s.autoTelemetry ? "auto" : "manual",
      interval: s.uiPrefs?.telemetryInterval ?? 8,
      preparedBatches: s.telemetryPrepared,
      delivery:
        "Auto: compact pulse via passive tool_result additionalContext at configured observed-turn cadence; prepared does not prove provider receipt or eviction. UI mode emits no model context.",
    },
    scope:
      "Completed turn_end events since load/reset; not a billing ledger. Zero-filled or missing usage is unknown, not zero cost. Do not add these to recorded branch totals. Current in-flight turn is excluded.",
  };
}
export async function breakdown(ctx: any) {
  if (typeof ctx.getContextBreakdown !== "function") return { unavailable: "Host does not expose getContextBreakdown" };
  try {
    const b = await ctx.getContextBreakdown();
    if (!b) return { unavailable: "No active session estimate" };
    return {
      categories: b.categories,
      usedTokens: b.usedTokens,
      freeTokens: b.freeTokens,
      contextWindow: b.contextWindow,
      autoCompactBufferTokens: b.autoCompactBufferTokens,
      thresholdTokens: b.thresholdTokens,
      scope: "Host estimate; may not reflect post-transform wire payload.",
    };
  } catch (e) {
    return { unavailable: String(e) };
  }
}
