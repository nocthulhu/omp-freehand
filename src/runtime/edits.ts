import { notifyUI } from "../ui.ts";
import { modelKey } from "../common.ts";
import type { State } from "../common.ts";
import { ASSISTANT_ID } from "../context.ts";
import { buildTranscript, cacheEditDecision, emptyStructural } from "../transcript.ts";
import { cacheWarmWindowMs, countRecordedRequests } from "../context-economics.ts";
import type { OmpReadSettingKey } from "../native.ts";
import type { BaseRuntime, FileRuntime, HookCtx } from "./context.ts";
import type { createToolProfile } from "./profile.ts";

// OMP runs notes-backed context windows only while all four tools are active
// (agent-session EXPERIMENTAL_CONTEXT_REQUIRED_TOOLS). Read-only: Freehand never sets the flag.
export const OMP_NOTES_TOOLS = ["context_notes", "new_context", "read", "grep"];

// The cost/model context both cache-aware edit sites decide from.
export function cacheDecisionContext(ctx: HookCtx, r: FileRuntime, branch: readonly unknown[], s?: State) {
  return {
    model: modelKey(ctx),
    lastModel: r.lastRequestModel ?? null,
    lastRequestAt: r.lastRequestAt,
    now: Date.now(),
    inputCost: ctx.model?.cost?.input,
    cacheReadCost: ctx.model?.cost?.cacheRead,
    cacheWriteCost: ctx.model?.cost?.cacheWrite,
    requestsSoFar: countRecordedRequests(branch),
    warmWindowMs: s?.ompCacheWarmWindowMs,
    appendOnly: s?.editTiming === "cold-only" || s?.ompAppendOnlyContext === true,
  };
}

// OMP's built-in append-only providers (packages/catalog/src/compat/rules.json).
const APPEND_ONLY_AUTO_PROVIDERS: Record<string, true> = {
  deepseek: true,
  xiaomi: true,
  sglang: true,
  ollama: true,
  "ollama-cloud": true,
  "lm-studio": true,
  "llama.cpp": true,
  google: true,
  "google-vertex": true,
};

export function isAppendOnlyActive(setting: unknown, model: string | null | undefined): boolean {
  if (setting === "on") return true;
  if (setting === "off") return false;
  if (setting === "auto") {
    const provider = (model ?? "").split("/")[0]?.toLowerCase() ?? "";
    return APPEND_ONLY_AUTO_PROVIDERS[provider] === true || /\b(?:deepseek|xiaomi|sglang)\b/i.test(model ?? "");
  }
  return false;
}

type UsageEditsDeps = BaseRuntime & Pick<ReturnType<typeof createToolProfile>, "apply">;

export function createUsageEdits(R: UsageEditsDeps) {
  const native = R.native;
  const rt = R.rt;
  // Pressure (percent) and window from one host usage reading; unknown fields stay null.
  function usageReading(usage: unknown): { pressure: number | null; contextWindow: number | null } {
    if (!usage || typeof usage !== "object") return { pressure: null, contextWindow: null };
    const {
      percent: reported,
      tokens: rawTokens,
      contextWindow: rawWindow,
    } = usage as { percent?: unknown; tokens?: unknown; contextWindow?: unknown };
    const contextWindow =
      typeof rawWindow === "number" && Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : null;
    if (typeof reported === "number" && Number.isFinite(reported)) return { pressure: reported, contextWindow };
    if (typeof rawTokens !== "number" || !Number.isFinite(rawTokens) || contextWindow === null)
      return { pressure: null, contextWindow };
    const computed = (100 * rawTokens) / contextWindow;
    return { pressure: Number.isFinite(computed) ? computed : null, contextWindow };
  }
  async function contextReading(
    ctx: { getContextUsage?: () => unknown } | null | undefined,
  ): Promise<{ pressure: number | null; contextWindow: number | null }> {
    try {
      if (typeof ctx?.getContextUsage !== "function") return { pressure: null, contextWindow: null };
      return usageReading(await ctx.getContextUsage());
    } catch {
      return { pressure: null, contextWindow: null };
    }
  }
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });

  // Only request-shape rejections justify undoing the adoption that preceded
  // the request. Rate limits, 5xx, network failures and aborts do not.
  function rejectionReason(errorMessage: string): string | null {
    const text = errorMessage;
    const status =
      text.match(
        /\b(?:http|statusCode|status(?:\s+code)?|response(?:\s+status)?|code|error)\b[^0-9\n]{0,24}\b(400|413|415|422)\b/i,
      )?.[1] ??
      text.match(
        /\b(400|413|415|422)\s*(?:bad request|payload too large|request entity too large|unsupported media type|unprocessable(?: entity)?)\b/i,
      )?.[1] ??
      text.match(/(?:^|\n)\s*(400|413|415|422)\b/)?.[1];
    if (status) return `HTTP ${status}`;
    const named = text.match(
      /\b(bad request|payload too large|request entity too large|unsupported media type|unprocessable entity)\b/i,
    )?.[1];
    if (named) {
      const code = /bad request/i.test(named)
        ? 400
        : /payload too large|request entity too large/i.test(named)
          ? 413
          : /unsupported media type/i.test(named)
            ? 415
            : 422;
      return `HTTP ${code}`;
    }
    if (/\binvalid[_\s-]?(?:api[_\s-]?)?request\b/i.test(text) || /\brequest (?:is |was )?invalid\b/i.test(text))
      return "invalid request";
    if (
      /\btool[_ ]?(?:use|result|calls?|messages?)\b[^.\n]{0,200}\b(?:pair|paired|pairing|match|mismatch|missing|without|unmatched|orphan|correspond|must|expect|preced)/i.test(
        text,
      ) ||
      /\b(?:pair|paired|pairing|match|mismatch|missing|without|unmatched|orphan|preced)[^.\n]{0,200}\btool[_ ]?(?:use|result|calls?|messages?)\b/i.test(
        text,
      ) ||
      /\brole\s*['"]?tool['"]?[^.\n]{0,200}\btool[_ ]?calls?\b/i.test(text)
    )
      return "tool_use/tool_result pairing";
    if (
      /\bvalidation\b[^.\n]{0,40}\b(?:error|failed|failure|exception)\b/i.test(text) ||
      /\b(?:error|failed|failure)\b[^.\n]{0,40}\bvalidation\b/i.test(text) ||
      /\b(?:failed|unable)\s+to\s+validate\b/i.test(text)
    )
      return "validation";
    return null;
  }

  async function readOmpSetting(ctx: HookCtx, key: OmpReadSettingKey, booleanOnly: boolean): Promise<unknown> {
    try {
      if (typeof native.ompSetting === "function") return await native.ompSetting(ctx, key);
      if (booleanOnly && typeof native.ompFlag === "function") return await native.ompFlag(ctx, key);
    } catch {
      /* unknown handle */
    }
    return null;
  }
  async function readOmpNotes(ctx: HookCtx): Promise<boolean | null> {
    const value = await readOmpSetting(ctx, "compactionExperimentalContextManagement", true);
    return typeof value === "boolean" ? value : null;
  }
  async function syncOmpSettings(s: State, ctx: HookCtx): Promise<void> {
    try {
      const notes = await readOmpSetting(ctx, "compactionExperimentalContextManagement", true);
      if (typeof notes === "boolean") s.ompNotes = notes;
      const evalNamespaces = await readOmpSetting(ctx, "mcpEvalNamespaces", true);
      if (typeof evalNamespaces === "boolean") s.ompEvalNamespaces = evalNamespaces;
      const toolsCommands = await readOmpSetting(ctx, "toolsCommands", true);
      if (typeof toolsCommands === "boolean") s.ompToolsCommands = toolsCommands;
      const snapcompact = await readOmpSetting(ctx, "snapcompactToolResults", true);
      if (typeof snapcompact === "boolean") s.ompSnapcompactToolResults = snapcompact;
      const [cacheRetention, cacheKeepalive, cacheWarming] = await Promise.all([
        readOmpSetting(ctx, "providersCacheRetention", false),
        readOmpSetting(ctx, "providersAnthropicCacheKeepalive", false),
        readOmpSetting(ctx, "providersCacheWarming", false),
      ]);
      if (cacheRetention != null || cacheKeepalive != null || cacheWarming != null) {
        s.ompCacheWarmWindowMs = cacheWarmWindowMs({
          model: modelKey(ctx),
          cacheRetention: typeof cacheRetention === "string" ? cacheRetention : null,
          anthropicCacheKeepalive: typeof cacheKeepalive === "boolean" ? cacheKeepalive : null,
          cacheWarming: typeof cacheWarming === "string" ? cacheWarming : null,
        });
      }
      const appendOnly = await readOmpSetting(ctx, "providerAppendOnlyContext", false);
      if (typeof appendOnly === "string") s.ompAppendOnlyContext = isAppendOnlyActive(appendOnly, modelKey(ctx));
    } catch {
      /* settings are advisory; never fail a hook */
    }
  }
  async function refreshOmpNotes(s: State, ctx: HookCtx) {
    const prevNotes = s.ompNotes;
    const prevEvalNs = s.ompEvalNamespaces;
    await syncOmpSettings(s, ctx);
    const notesChanged =
      s.ompNotes !== undefined &&
      s.ompNotes !== prevNotes &&
      s.profile === "bash" &&
      OMP_NOTES_TOOLS.every((t) => s.original.includes(t));
    const evalChanged =
      s.ompEvalNamespaces !== undefined &&
      s.ompEvalNamespaces !== prevEvalNs &&
      s.mcpMode === "lazy" &&
      s.profile !== "off" &&
      s.profile !== "custom";
    if (!notesChanged && !evalChanged) return;
    try {
      await R.apply(s, s.profile);
    } catch (e) {
      s.ompNotes = prevNotes;
      s.ompEvalNamespaces = prevEvalNs;
      notifyUI(ctx, `Freehand: tool selection unchanged after OMP notes setting changed: ${String(e)}`, "warning");
    }
  }
  // Edit timing owns when every context edit reaches the model. With cache-aware or
  // cold-only timing a new or changed freehand_context edit is held, like a
  // transcript-file edit, until the cache is cold or the edit pays back its cache
  // rebuild; immediate applies it at once.
  function timedToolEdits(
    s: State,
    ctx: HookCtx,
    messages: unknown[],
    branch: readonly unknown[],
    edits: Map<string, string>,
  ): Map<string, string> {
    const r = rt(s);
    const previous = r.appliedToolEdits;
    const commit = (out: Map<string, string>) => {
      r.appliedToolEdits = out;
      return out;
    };
    if (s.editTiming !== "cache-aware" && s.editTiming !== "cold-only") return commit(edits);
    const pending = [...edits].filter(
      ([id, text]) => s.layout?.positions.has(id) && !s.ambiguousIds?.has(id) && previous?.get(id) !== text,
    );
    if (!pending.length) return commit(edits);
    const heldIds = new Set(pending.map(([id]) => id));
    const visible = new Map(edits);
    for (const id of heldIds) {
      const last = previous?.get(id);
      if (last === undefined) visible.delete(id);
      else visible.set(id, last);
    }
    let decision;
    try {
      const doc = buildTranscript(
        messages,
        branch,
        new Map([...visible].filter(([id]) => !ASSISTANT_ID.test(id))),
        emptyStructural(),
        "safe",
        { incremental: false },
      );
      decision = cacheEditDecision({
        doc,
        changes: {
          status: "changed",
          toolEdits: pending.map(([id, replacement]) => ({ id, replacement })),
          omitGroups: [],
          restoreGroups: [],
          notes: [],
          textEdits: [],
          assistantEdits: [],
          noteDrops: [],
          notesChanged: false,
        },
        ...cacheDecisionContext(ctx, r, branch, s),
      });
    } catch {
      return commit(edits);
    }
    if (decision.apply) return commit(edits);
    const calls = Number.isFinite(decision.breakEvenCalls) ? Math.ceil(decision.breakEvenCalls) : "∞";
    r.status =
      s.editTiming === "cold-only"
        ? "freehand_context edit held (cold-only edit timing; waits for cold cache or pressure)"
        : `freehand_context edit held (cache-aware edit timing, ~${calls} calls to break even)`;
    return commit(visible);
  }
  return {
    usageReading,
    contextReading,
    reply,
    rejectionReason,
    readOmpNotes,
    refreshOmpNotes,
    syncOmpSettings,
    timedToolEdits,
  };
}
