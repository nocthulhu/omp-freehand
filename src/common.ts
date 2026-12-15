import type { PresetTarget } from "./settings.ts";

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
  MediaEditsMode,
} from "./settings.ts";
import type { PromptCache } from "./perf.ts";
import type { SkillScope } from "./skills.ts";
import type { McpMode } from "./mcp-lazy.ts";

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
// Shared strict-schema selector normalization: empty/whitespace-only `id` and
// empty `ids` are absent. Callers validate every `ids` element before use.
export type NormalizedIdSelector =
  | { ok: true; kind: "none" }
  | { ok: true; kind: "single"; id: string }
  | { ok: true; kind: "many"; ids: unknown[] }
  | { ok: false; reason: "both" };
export function normalizeIdSelector(id: unknown, ids: unknown): NormalizedIdSelector {
  const one = typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
  const many = Array.isArray(ids) && ids.length > 0 ? ids : undefined;
  if (one !== undefined && many !== undefined) return { ok: false, reason: "both" };
  if (one !== undefined) return { ok: true, kind: "single", id: one };
  if (many !== undefined) return { ok: true, kind: "many", ids: many };
  return { ok: true, kind: "none" };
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
export type SkillRow = { name: string; description: string; scope?: SkillScope; family?: string };
export type PromptMode = "normal" | "minimal" | "freehand" | "descriptive" | "raw";
export type TacticsReport = {
  mode: PromptMode;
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
    foldedCount?: number;
    visibleCount?: number;
    families?: Array<{ family: string; count: number; partial: boolean; scope: "foreign-project" | "grouped" }>;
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
  ompEvalNamespaces?: boolean;
  ompCacheWarmWindowMs?: number;
  ompAppendOnlyContext?: boolean;
  ompToolsCommands?: boolean;
  ompSnapcompactToolResults?: boolean;
  preset?: string;
  presetLabel?: string;
  presetSource?: PresetTarget["source"];
  presetRule?: string;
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
  customTools?: string[];
  // Last profile selection, excluding separately tracked dynamic-grant additions.
  // OMP-side changes are measured against this selection.
  appliedTools?: string[];
  memoryMode: MemoryMode;
  effortGrant?: EffortGrant;
  promptMode: PromptMode;
  transcript?: TranscriptWorkspace;
  transcriptBusy?: boolean;
  skillMode: "native" | "full" | "catalog" | "compact" | "off";
  mcpMode: McpMode;
  lazyMcpEnabled?: Set<string>;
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
  mediaEdits?: MediaEditsMode;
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
