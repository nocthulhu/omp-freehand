import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcriptPathFor } from "./transcript.ts";

// Session-only native setting overrides via OMP's runtime settings registry.
// The plugin entry (index.ts) passes the host's setting handles in, imported
// statically so OMP maps them to its live modules; core and the Node tests stay
// free of the host package. A missing registry is reported through the plugin's
// status/doctor surfaces and never thrown into a hook.
//
// Each override is tracked per session. Before the first write to a setting the
// adapter captures its provenance (config/settings.ts getProvenance): a prior
// runtime override is remembered and restored on clear, otherwise the runtime
// layer entry is removed, revealing the persisted/default value underneath.

export type RemindersMode = "native" | "off";
export type TtsrMode = "native" | "off";
export type IntentTracingMode = "native" | "off";
export type BashOutputMode = "native" | "raw";
export type AutoPruneMode = "native" | "off";
export type OmpReadSettingKey =
  | "compactionExperimentalContextManagement"
  | "mcpEvalNamespaces"
  | "providersAnthropicCacheKeepalive"
  | "providersCacheRetention"
  | "providersCacheWarming"
  | "providerAppendOnlyContext"
  | "toolsCommands"
  | "snapcompactToolResults"
  | "bashInterceptorEnabled"
  | "toolInterceptorEnabled";

export type PromptTemplateBinding = { pattern: string; path: string };

export type NativeState = {
  profile: string;
  compactionMode: string;
  compactionReserve: number;
  skillMode: string;
  reminders: RemindersMode;
  ttsr?: TtsrMode;
  intentTracing?: IntentTracingMode;
  bashOutput?: BashOutputMode;
  autoPrune?: AutoPruneMode;
  /** Session-only `systemPromptTemplates` entry for descriptive mode. */
  promptTemplate?: PromptTemplateBinding | null;
};
export type NativeCompactionReport = {
  mode: "last-resort" | "freehand";
  window: number | null;
  thresholdTokens: number | null;
  fallback: boolean;
  note?: string;
};

export type NativeSyncReport = {
  available: boolean;
  reason?: string;
  applied: string[];
  cleared: string[];
  compaction?: NativeCompactionReport;
};

export type TranscriptLocation = {
  path: string;
  location: "native" | "temp";
  /** What the prompt should name for the model (local:// for native artifacts, else the file path). */
  address: string;
  root: string | null;
};

export type NativeAdapter = {
  sync(ctx: NativeContext, state: NativeState): Promise<NativeSyncReport>;
  clear(ctx: NativeContext): Promise<string[]>;
  isolate(ctx: NativeContext): Promise<{ restored: string[]; promptAffected: boolean }>;
  resolveTranscript(ctx: NativeContext, sessionId: string): Promise<TranscriptLocation>;
  /** Read-only view of an OMP feature flag Freehand must respect; null when unknown. */
  ompFlag?(ctx: NativeContext, key: OmpReadSettingKey): Promise<boolean | null>;
  /** Read-only view of any OMP setting Freehand must respect; null when unknown. */
  ompSetting?(ctx: NativeContext, key: OmpReadSettingKey): Promise<unknown>;
};

// Subagents can share their parent's local:// root, so each in-scope subagent
// gets its own file names there (`freehand-transcript.<agent>.json`).
export function sessionFileName(ctx: NativeContext, file: string): string {
  if (ctx.agent?.kind !== "sub") return file;
  const tag =
    String(ctx.agent.id ?? ctx.agent.name ?? "sub")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "sub";
  const dot = file.lastIndexOf(".");
  return dot > 0 ? `${file.slice(0, dot)}.${tag}${file.slice(dot)}` : `${file}.${tag}`;
}

export type NativeContext = {
  cwd?: string;
  sessionManager?: {
    getSessionId?(): string | null;
    getArtifactsDir?(): string | null;
  };
  localProtocolOptions?: {
    getArtifactsDir?(): string | null;
    getSessionId?(): string | null;
  };
  model?: { contextWindow?: unknown };
  getContextBreakdown?(): Promise<{ contextWindow?: unknown } | null | undefined>;
  agent?: { kind?: string; id?: string; name?: string };
};

type AnyHandle = {
  id?: string;
  override(settings: ScopedSettings, value: unknown): void;
  get?(settings: ScopedSettings): unknown;
  provenance?(settings: ScopedSettings): string;
};

export type ScopedSettings = {
  overlayParent?(): ScopedSettings | null | undefined;
  getProvenance?(handle: AnyHandle): string | undefined;
};

export type HostHandles = {
  findScopedSettings(cwd?: string): ScopedSettings | null | undefined;
  compactionThresholdPercent?: AnyHandle;
  compactionIdleEnabled?: AnyHandle;
  compactionThresholdTokens?: AnyHandle;
  compactionModelThresholdsEnabled?: AnyHandle;
  compactionModelThresholds?: AnyHandle;
  compactionSupersedeReads?: AnyHandle;
  compactionDropUseless?: AnyHandle;
  ttsrEnabled?: AnyHandle;
  intentTracing?: AnyHandle;
  outputMaxColumns?: AnyHandle;
  shellMinimizerEnabled?: AnyHandle;
  todoMidRunNudges?: AnyHandle;
  cacheWarmingStrategy?: AnyHandle;
  skillful?: AnyHandle;
  todoReminders?: AnyHandle;
  systemPromptTemplates?: AnyHandle;
  compactionExperimentalContextManagement?: AnyHandle;
  mcpEvalNamespaces?: AnyHandle;
  providersAnthropicCacheKeepalive?: AnyHandle;
  providersCacheRetention?: AnyHandle;
  providersCacheWarming?: AnyHandle;
  providerAppendOnlyContext?: AnyHandle;
  toolsCommands?: AnyHandle;
  snapcompactToolResults?: AnyHandle;
  bashInterceptorEnabled?: AnyHandle;
  toolInterceptorEnabled?: AnyHandle;
  resolveLocalRoot?: (
    options: { getArtifactsDir?: () => string | null; getSessionId?: () => string | null },
    platform?: string,
  ) => string;
};

type HostLoader = () => Promise<HostHandles | null>;

// OMP session/internal-urls/local-root.ts: the last segment of a session's local:// root.
const LOCAL_ROOT_DIR = "local";
// The transcript file inside the local root; addressable as local://freehand-transcript.json.
// The transcript file inside the local root; addressable as local://freehand-transcript.json.
const TRANSCRIPT_FILENAME = "freehand-transcript.json";
// OMP session/settings.ts `cfgSystemPromptTemplates`: model-selector substring -> absolute template path.
const TEMPLATE_SETTING = "systemPromptTemplates";
// resolveThresholdTokens clamps a configured percentage to 1-99; the setting itself
// is a plain number (default -1). The plugin's 50-99 reserve fits this range.
const MIN_PERCENT = 1;
const MAX_PERCENT = 99;
// FreeHand compacts at contextWindow - 16384 tokens. A known window becomes a
// fixed token threshold (it outranks percent in OMP); otherwise the adapter
// keeps last-resort behavior and reports the fallback.
const FREEHAND_COMPACTION_BUFFER = 16384;

function clampReserve(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 95;
  return Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, n));
}

// The plugin entry (index.ts) supplies host handles through static imports,
// which OMP maps to its live modules; without them native overrides are off.
async function loadHost(): Promise<HostHandles | null> {
  throw new Error("host handles were not provided by the plugin entry");
}
const positiveWindow = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

// ctx.model.contextWindow first; otherwise the host's context breakdown. Re-read
// on every sync so a model change recomputes the fixed threshold.
async function contextWindowOf(ctx: NativeContext): Promise<number | null> {
  const direct = ctx.model?.contextWindow;
  if (positiveWindow(direct)) return direct;
  try {
    const breakdown = await ctx.getContextBreakdown?.();
    const window = breakdown && typeof breakdown === "object" ? breakdown.contextWindow : undefined;
    if (positiveWindow(window)) return window;
  } catch {
    /* unknown */
  }
  return null;
}

type OverrideRecord = {
  handle: AnyHandle;
  hadPriorRuntime: boolean;
  priorValue: unknown;
  isolated?: boolean;
  value?: unknown;
};
type BaselineRecord = { handle: AnyHandle; value: unknown };
// Baselines are keyed by the settings object the override was applied to, so a
// different adapter/session can find ancestor overrides through overlayParent.
const overrideBaselines = new WeakMap<object, Map<string, BaselineRecord>>();

// An empty systemPromptTemplates file makes OMP keep its bundled prompt (it logs
// a warning and falls back); used to shadow an inherited descriptive template.
let stockTemplate: string | undefined;
function stockTemplatePath(): string {
  if (stockTemplate) return stockTemplate;
  const dir = join(tmpdir(), "omp-freehand");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "stock-system-prompt.md");
  writeFileSync(path, "\n");
  stockTemplate = path;
  return path;
}

type TemplateInjection = PromptTemplateBinding & {
  /** Effective entry this session replaced, restored while the pattern moves. */
  prior: string | undefined;
  /** Last record written; used only when the host handle cannot be read. */
  last: Record<string, string>;
};

function asTemplateRecord(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [pattern, path] of Object.entries(value as Record<string, unknown>)) {
    if (typeof path === "string") out[pattern] = path;
  }
  return out;
}

export function createNativeAdapter(options: { loadHost?: HostLoader } = {}): NativeAdapter {
  const templates = new Map<string, TemplateInjection>();
  const loader = options.loadHost ?? loadHost;
  let host: HostHandles | null | undefined; // undefined = not loaded yet
  let loading: Promise<HostHandles | null> | null = null;
  let reason: string | undefined;
  const sessions = new Map<string, Map<string, OverrideRecord>>();

  const ensure = async (): Promise<HostHandles | null> => {
    if (host !== undefined) return host;
    if (!loading) {
      loading = (async () => {
        try {
          const loaded = await loader();
          if (!loaded || typeof loaded.findScopedSettings !== "function") {
            reason = "Native settings registry is unavailable in this host.";
            host = null;
          } else {
            host = loaded;
            reason = undefined;
          }
        } catch (e) {
          reason = `Native settings modules are unavailable: ${String(e)}`;
          host = null;
        }
        return host;
      })();
    }
    return loading;
  };

  const keyFor = (ctx: NativeContext): string => {
    try {
      const id = ctx.sessionManager?.getSessionId?.();
      if (typeof id === "string" && id) return id;
    } catch {
      /* fall through */
    }
    const cwd = typeof ctx.cwd === "string" ? ctx.cwd : "";
    return cwd || "default";
  };

  const settingsFor = (h: HostHandles, ctx: NativeContext): ScopedSettings | null => {
    try {
      return h.findScopedSettings(ctx.cwd) ?? null;
    } catch {
      return null;
    }
  };

  const applyKey = (
    settings: ScopedSettings,
    records: Map<string, OverrideRecord>,
    id: string,
    handle: AnyHandle | undefined,
    value: unknown,
    applied: string[],
  ): void => {
    if (!handle || typeof handle.override !== "function") return;
    try {
      const existing = records.get(id);
      if (!existing) {
        // First write for this session: remember a prior runtime override so
        // clearing does not delete someone else's session-only value.
        let hadPriorRuntime = false;
        let priorValue: unknown;
        try {
          const provenance =
            typeof handle.provenance === "function"
              ? handle.provenance(settings)
              : typeof settings.getProvenance === "function"
                ? settings.getProvenance(handle)
                : undefined;
          if (provenance === "runtime") {
            hadPriorRuntime = true;
            priorValue = handle.get?.(settings);
          }
        } catch {
          /* treat as no prior runtime override */
        }
        let baselineValue: unknown;
        try {
          baselineValue = handle.get?.(settings);
        } catch {
          baselineValue = undefined;
        }
        let storedBaselines = overrideBaselines.get(settings);
        if (!storedBaselines) {
          storedBaselines = new Map();
          overrideBaselines.set(settings, storedBaselines);
        }
        if (!storedBaselines.has(id)) storedBaselines.set(id, { handle, value: baselineValue });
        handle.override(settings, value);
        records.set(id, { handle, hadPriorRuntime, priorValue, value });
      } else {
        handle.override(settings, value);
        existing.value = value;
      }
      if (!applied.includes(id)) applied.push(id);
    } catch (e) {
      reason = `Could not override ${id}: ${String(e)}`;
    }
  };

  const restoreKey = (
    settings: ScopedSettings,
    records: Map<string, OverrideRecord>,
    id: string,
    cleared: string[],
  ): void => {
    const rec = records.get(id);
    if (!rec) return;
    try {
      if (rec.hadPriorRuntime) rec.handle.override(settings, rec.priorValue);
      else rec.handle.override(settings, undefined);
    } catch {
      /* best effort; never throw into a hook */
    }
    records.delete(id);
    const baselines = overrideBaselines.get(settings);
    if (baselines) {
      baselines.delete(id);
      if (!baselines.size) overrideBaselines.delete(settings);
    }
    if (!cleared.includes(id)) cleared.push(id);
  };

  // Merge our one model pattern into the CURRENT effective record so entries
  // configured elsewhere survive. A model change restores the entry the prior
  // pattern replaced before writing the new one; clearing uses restoreKey's
  // provenance-aware path and restores the whole prior record.
  const mergeTemplate = (
    h: HostHandles,
    settings: ScopedSettings,
    key: string,
    binding: PromptTemplateBinding,
  ): Record<string, string> | null => {
    const handle = h.systemPromptTemplates;
    if (!handle || typeof handle.override !== "function") {
      reason = "systemPromptTemplates is unavailable in this host.";
      return null;
    }
    const previous = templates.get(key);
    let current: Record<string, string> = {};
    try {
      current = asTemplateRecord(handle.get?.(settings)) ?? (previous ? { ...previous.last } : {});
    } catch {
      current = previous ? { ...previous.last } : {};
    }
    if (previous) {
      const currentPath = current[previous.pattern];
      if (currentPath === undefined || currentPath === previous.path) {
        if (previous.prior !== undefined) current[previous.pattern] = previous.prior;
        else delete current[previous.pattern];
      }
    }
    const prior = current[binding.pattern];
    current[binding.pattern] = binding.path;
    templates.set(key, { ...binding, prior, last: { ...current } });
    return current;
  };

  const sync = async (ctx: NativeContext, state: NativeState): Promise<NativeSyncReport> => {
    const h = await ensure();
    if (!h) return { available: false, reason, applied: [], cleared: [] };
    const settings = settingsFor(h, ctx);
    if (!settings) {
      return {
        available: false,
        reason: "No scoped native settings are available for this session.",
        applied: [],
        cleared: [],
      };
    }
    const key = keyFor(ctx);
    let records = sessions.get(key);
    if (!records) {
      records = new Map();
      sessions.set(key, records);
    }
    const applied: string[] = [];
    const cleared: string[] = [];
    const desired = new Map<string, { handle: AnyHandle | undefined; value: unknown }>();

    const notes: string[] = [];
    let compactionReport: NativeCompactionReport | undefined;

    if (state.profile !== "off") {
      const mode = state.compactionMode;
      if (mode === "last-resort" || mode === "freehand") {
        let window: number | null = null;
        let thresholdTokens: number | null = null;
        let fallback = mode === "last-resort";
        if (mode === "freehand") {
          window = await contextWindowOf(ctx);
          if (window !== null && window > FREEHAND_COMPACTION_BUFFER) {
            thresholdTokens = window - FREEHAND_COMPACTION_BUFFER;
            // Fixed tokens outrank percent in OMP (agent-core compaction.ts).
            desired.set("compaction.thresholdTokens", {
              handle: h.compactionThresholdTokens,
              value: thresholdTokens,
            });
          } else {
            fallback = true;
            notes.push(
              window === null
                ? "FreeHand compaction: context window unknown; using last-resort percent threshold."
                : `FreeHand compaction: context window ${window} is too small; using last-resort percent threshold.`,
            );
          }
        }
        if (fallback) {
          // Raise OMP's native threshold to the reserve and disable idle compaction.
          // Manual /compact and overflow recovery stay native: enabled is untouched.
          desired.set("compaction.thresholdPercent", {
            handle: h.compactionThresholdPercent,
            value: clampReserve(state.compactionReserve),
          });
          // A pre-existing fixed token limit outranks the percentage; neutralize it.
          // On a repeat sync the read back is our own -1, so ownership—not the
          // effective value—must keep it neutralized; otherwise clearing the
          // now-undesired record would revive the saved host limit over the reserve.
          // An unowned -1 (host default or another layer's value) is left untouched.
          let tokens: unknown;
          try {
            tokens = h.compactionThresholdTokens?.get?.(settings);
          } catch {
            /* leave a fixed limit in place if it cannot be read */
          }
          if (records.get("compaction.thresholdTokens")?.value === -1 || (typeof tokens === "number" && tokens > 0)) {
            desired.set("compaction.thresholdTokens", { handle: h.compactionThresholdTokens, value: -1 });
          }
        }
        desired.set("compaction.idleEnabled", { handle: h.compactionIdleEnabled, value: false });
        // Per-model entries outrank both fields; disable them for this session
        // only when they exist and are enabled. As above, a repeat sync reads
        // back our own false, so an owned neutralization stays desired while
        // entries exist; an unowned false is left untouched.
        try {
          const enabled = h.compactionModelThresholdsEnabled?.get?.(settings);
          const thresholds = h.compactionModelThresholds?.get?.(settings);
          const hasEntries =
            !!thresholds && typeof thresholds === "object" && Object.keys(thresholds as object).length > 0;
          const ownDisabled = records.get("compaction.modelThresholdsEnabled")?.value === false;
          if (hasEntries && (enabled === true || ownDisabled)) {
            desired.set("compaction.modelThresholdsEnabled", {
              handle: h.compactionModelThresholdsEnabled,
              value: false,
            });
          }
        } catch {
          /* leave model entries in place if they cannot be read */
        }
        // Auto cache warming may compact the history to bridge a long tool call,
        // bypassing both explicit modes; keepalive never does.
        desired.set("providers.cacheWarmingStrategy", { handle: h.cacheWarmingStrategy, value: "keepalive" });
        compactionReport = {
          window,
          thresholdTokens,
          mode: mode as "last-resort" | "freehand",
          fallback,
          ...(notes.length ? { note: notes.join(" ") } : {}),
        };
      }
      if (state.promptTemplate && state.promptTemplate.pattern && state.promptTemplate.path) {
        const value = mergeTemplate(h, settings, key, state.promptTemplate);
        if (value) desired.set(TEMPLATE_SETTING, { handle: h.systemPromptTemplates, value });
      }
      // native leaves OMP's skillful untouched; off disables it; compact,
      // catalog, and full force skillful=true so OMP renders its enabled
      // skills even when the user disabled skillful in OMP.
      if (state.skillMode === "off") desired.set("skillful", { handle: h.skillful, value: false });
      else if (state.skillMode === "compact" || state.skillMode === "catalog" || state.skillMode === "full")
        desired.set("skillful", { handle: h.skillful, value: true });
      if (state.reminders === "off") {
        desired.set("todo.reminders", { handle: h.todoReminders, value: false });
        // OMP's own description says reminders=off also disables mid-run nudges,
        // but the two settings are independent; pin the nudge mode too.
        desired.set("todo.midRunNudges", { handle: h.todoMidRunNudges, value: "off" });
      }
      if (state.ttsr === "off") desired.set("ttsr.enabled", { handle: h.ttsrEnabled, value: false });
      if (state.intentTracing === "off") desired.set("tools.intentTracing", { handle: h.intentTracing, value: false });
      if (state.bashOutput === "raw") {
        // 0 disables the per-line cap; the shell minimizer is a separate stage.
        desired.set("tools.outputMaxColumns", { handle: h.outputMaxColumns, value: 0 });
        desired.set("shellMinimizer.enabled", { handle: h.shellMinimizerEnabled, value: false });
      }
      if (state.autoPrune === "off") {
        desired.set("compaction.supersedeReads", { handle: h.compactionSupersedeReads, value: false });
        desired.set("compaction.dropUseless", { handle: h.compactionDropUseless, value: false });
      }
    }
    for (const id of [...records.keys()]) if (!desired.has(id)) restoreKey(settings, records, id, cleared);
    if (!desired.has(TEMPLATE_SETTING)) templates.delete(key);
    for (const [id, row] of desired) applyKey(settings, records, id, row.handle, row.value, applied);
    return {
      available: true,
      ...(reason || notes.length ? { reason: [reason, ...notes].filter(Boolean).join(" ") } : {}),
      applied,
      cleared,
      ...(compactionReport ? { compaction: compactionReport } : {}),
    };
  };

  const clear = async (ctx: NativeContext): Promise<string[]> => {
    const h = await ensure();
    if (!h) return [];
    const settings = settingsFor(h, ctx);
    const key = keyFor(ctx);
    const records = sessions.get(key);
    const cleared: string[] = [];
    if (records && settings) for (const id of [...records.keys()]) restoreKey(settings, records, id, cleared);
    sessions.delete(key);
    templates.delete(key);
    return cleared;
  };

  const isolate = async (ctx: NativeContext): Promise<{ restored: string[]; promptAffected: boolean }> => {
    const h = await ensure();
    if (!h) return { restored: [], promptAffected: false };
    const settings = settingsFor(h, ctx);
    if (!settings) return { restored: [], promptAffected: false };
    const key = keyFor(ctx);
    let records = sessions.get(key);
    if (!records) {
      records = new Map();
      sessions.set(key, records);
    }
    const restored: string[] = [];
    const seen = new Set<string>();
    const visited = new Set<object>();
    let ancestor: ScopedSettings | null | undefined;
    try {
      ancestor = settings.overlayParent?.() ?? null;
    } catch {
      ancestor = null;
    }
    while (ancestor && typeof ancestor === "object" && !visited.has(ancestor)) {
      visited.add(ancestor);
      const baselines = overrideBaselines.get(ancestor);
      if (baselines)
        for (const [id, baseline] of baselines) {
          if (seen.has(id) || records.has(id)) continue;
          try {
            let value = baseline.value;
            if (id === TEMPLATE_SETTING) {
              // Record settings deep-merge across overlay layers, so restoring the
              // baseline record cannot remove the inherited model pattern. Point each
              // pattern the ancestor added at its baseline file, or at an empty file:
              // OMP then keeps its bundled prompt (system-prompt.ts:815-838).
              const before = asTemplateRecord(baseline.value) ?? {};
              const now = asTemplateRecord(baseline.handle.get?.(settings)) ?? {};
              const patch: Record<string, string> = {};
              for (const [pattern, path] of Object.entries(now)) {
                if (before[pattern] === path) continue;
                patch[pattern] = before[pattern] ?? stockTemplatePath();
              }
              value = patch;
            }
            baseline.handle.override(settings, value);
            records.set(id, {
              handle: baseline.handle,
              hadPriorRuntime: false,
              priorValue: undefined,
              isolated: true,
              value,
            });
            restored.push(id);
            seen.add(id);
          } catch (e) {
            reason = `Could not isolate ${id}: ${String(e)}`;
          }
        }
      try {
        ancestor = ancestor.overlayParent?.() ?? null;
      } catch {
        ancestor = null;
      }
    }
    return { restored, promptAffected: restored.includes(TEMPLATE_SETTING) || restored.includes("skillful") };
  };

  const resolveTranscript = async (ctx: NativeContext, sessionId: string): Promise<TranscriptLocation> => {
    const h = await ensure();
    let artifactsDir: string | null = null;
    try {
      const options = ctx.localProtocolOptions;
      if (options && typeof options.getArtifactsDir === "function") artifactsDir = options.getArtifactsDir() ?? null;
      else if (typeof ctx.sessionManager?.getArtifactsDir === "function")
        artifactsDir = ctx.sessionManager.getArtifactsDir() ?? null;
    } catch {
      artifactsDir = null;
    }
    // No native artifacts dir (e.g. --no-session): keep the old temp location.
    if (!artifactsDir) {
      const path = transcriptPathFor(sessionId);
      return { path, location: "temp", address: path, root: null };
    }
    // Prefer OMP's own resolver (it repeats the Windows long-path fallback);
    // mirror its artifacts/local root when the host module is unavailable.
    let root: string | null = null;
    if (h?.resolveLocalRoot) {
      try {
        const options = ctx.localProtocolOptions ?? {
          getArtifactsDir: () => artifactsDir,
          getSessionId: () => sessionId,
        };
        root = h.resolveLocalRoot(options);
      } catch {
        root = null;
      }
    }
    if (!root) root = join(artifactsDir, LOCAL_ROOT_DIR);
    const file = sessionFileName(ctx, TRANSCRIPT_FILENAME);
    return {
      path: join(root, file),
      location: "native",
      address: `local://${file}`,
      root,
    };
  };

  // Freehand never overrides these settings; it only reads them to adapt its behavior.
  const ompSetting = async (ctx: NativeContext, key: OmpReadSettingKey): Promise<unknown> => {
    const h = await ensure();
    if (!h) return null;
    let settings: ScopedSettings | null | undefined;
    try {
      settings = settingsFor(h, ctx);
    } catch {
      return null;
    }
    const handle = h[key];
    if (!settings || !handle || typeof handle.get !== "function") return null;
    try {
      const value = handle.get(settings);
      return value === undefined ? null : value;
    } catch {
      return null;
    }
  };

  // Backward-compatible boolean flag view over the same read-only registry access.
  const ompFlag = async (ctx: NativeContext, key: OmpReadSettingKey): Promise<boolean | null> => {
    const value = await ompSetting(ctx, key);
    return typeof value === "boolean" ? value : null;
  };

  return { sync, clear, isolate, resolveTranscript, ompFlag, ompSetting };
}
