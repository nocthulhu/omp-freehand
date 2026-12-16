import { usageFrom, resourceLedger, treeResources, footer } from "../resources.ts";
import {
  TOOL,
  ENTRY,
  BATCH_ENTRY,
  isEffort,
  liveReport,
  breakdown,
  allowedEfforts,
  normalizeIdSelector,
} from "../common.ts";
import type { Edit, Result, State } from "../common.ts";
import {
  isResult,
  textOf,
  searchRecordedText,
  textOnly,
  readEdits,
  markerFor,
  droppableEligible,
  hasImageBlock,
  nonTextBlockCount,
  mediaBytesEstimate,
  previewOf,
  ASSISTANT_ID,
  recordedAssistants,
  assistantAllowed,
  assistantInspect,
  eligible,
  archivedResults,
  historySearch,
  outputDiscovery,
  cacheAwareness,
  contextGroups,
  discardTranscript,
  exportTranscript,
  prepareTranscriptEdits,
  shortIdOf,
  resolveToolCallId,
} from "../context.ts";
import { textTokens } from "../context-economics.ts";
import { formatTokenCount } from "../format.ts";
import { operationHelp, modelDiscovery } from "../capabilities.ts";
import type { BaseRuntime, HookCtx } from "./context.ts";
import type { createRouting } from "./routing.ts";
import type { createUsageEdits } from "./edits.ts";
import type { createGrants } from "./grants.ts";

type ToolParams = {
  action: string;
  id?: string;
  ids?: string[];
  summary?: string;
  offset?: number;
  query?: string;
  level?: string;
  pageSize?: number;
};
type ToolDeps = BaseRuntime &
  Pick<ReturnType<typeof createRouting>, "pulseOptions" | "reclaimableReport"> &
  Pick<ReturnType<typeof createUsageEdits>, "reply"> &
  Pick<ReturnType<typeof createGrants>, "nativeContextStatus" | "activateDynamic" | "effortStatus">;
function withoutEconomicsScope<T extends { economics?: unknown }>(report: T) {
  const economics = report?.economics;
  if (!economics || typeof economics !== "object") return report;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(economics)) if (key !== "scope") rest[key] = value;
  return { ...report, economics: rest };
}

// Keep candidate rows below OMP Spotlight's line and output clipping thresholds.
// The shell still receives one JSON document; each normal result has its own line.
const INSPECT_PAGE_CHARS = 3_700;
const INSPECT_LINE_CHARS = 380;

function inspectJsonPage(meta: { total: number; offset: number }, rows: Iterable<unknown>): string {
  const header = JSON.stringify(meta, null, 1).slice(0, -2);
  const footer = (returned: number, nextOffset: number | null) =>
    `,\n "returned":${returned},\n "nextOffset":${nextOffset},\n "results":[\n`;
  const end = "\n ]\n}";
  const widestNextOffset = meta.total >= 1_000 ? meta.total : null;
  let chars = header.length + footer(meta.total, widestNextOffset).length + end.length;
  const lines: string[] = [];
  for (const row of rows) {
    const json = JSON.stringify(row);
    const line = json.length <= INSPECT_LINE_CHARS ? `  ${json}` : `  ${JSON.stringify(row, null, 1)}`;
    const cost = line.length + (lines.length ? 2 : 0);
    if (lines.length && chars + cost > INSPECT_PAGE_CHARS) break;
    lines.push(line);
    chars += cost;
  }
  const endOffset = meta.offset + lines.length;
  return header + footer(lines.length, endOffset < meta.total ? endOffset : null) + lines.join(",\n") + end;
}

export function createContextTool(R: ToolDeps) {
  const pi = R.pi;
  const z = R.z;
  const get = R.get;
  const UNHANDLED = Symbol("freehand-unhandled");
  type ExecCtx = { s: State; ctx: HookCtx; params: ToolParams; signal: AbortSignal | undefined; offset: number };
  type FullExecCtx = ExecCtx & {
    branch: readonly unknown[];
    savedEdits: Map<string, string>;
    edits: Map<string, string>;
  };
  const isMessageEntry = (entry: unknown): entry is { type: "message"; message: Result } =>
    !!entry &&
    typeof entry === "object" &&
    "type" in entry &&
    entry.type === "message" &&
    "message" in entry &&
    isResult(entry.message);
  function resultIds(active: readonly Result[], branch: readonly unknown[], extra?: Iterable<string>): string[] {
    const ids = new Set(extra);
    for (const m of active) ids.add(m.toolCallId);
    for (const entry of branch) if (isMessageEntry(entry)) ids.add(entry.message.toolCallId);
    return [...ids];
  }
  function register(mode: "essential" | "discoverable") {
    if (R.registered) return;
    // Detect a previously loaded Freehand when OMP exposes its native inventory.
    if (typeof pi.getAllTools === "function" && pi.getAllTools().some((t) => t?.name === TOOL))
      throw new Error("Duplicate Freehand tool detected.");
    R.registeredLoadMode = mode;
    const handleInfoActions = async (ec: ExecCtx) => {
      const { s, ctx, params, signal } = ec;
      if (params.action === "help") return R.reply(JSON.stringify(operationHelp(params.query), null, 2));
      if (params.action === "pulse") {
        if (signal?.aborted) return R.reply("Cancelled.");
        return R.reply(await footer(ctx, s, R.pulseOptions(ctx, s)));
      }
      if (params.action === "tools") {
        try {
          return R.reply(JSON.stringify(await R.activateDynamic(s, ctx, params, signal), null, 2));
        } catch (e) {
          return R.reply(
            JSON.stringify({ changed: false, status: "unavailable-or-rejected", reason: String(e) }, null, 2),
          );
        }
      }
      if (params.action === "models") {
        if (signal?.aborted) return R.reply("Cancelled.");
        try {
          return R.reply(JSON.stringify(modelDiscovery(ctx, params.query, params.offset), null, 2));
        } catch {
          return R.reply(
            JSON.stringify({
              status: "unavailable",
              reason: "Host catalog query failed; native OMP selection remains available",
            }),
          );
        }
      }
      return UNHANDLED;
    };
    const handleEffort = async (ec: ExecCtx) => {
      const { s, ctx, params, signal } = ec;
      if (params.action === "effort") {
        if (signal?.aborted) return R.reply("Cancelled.");
        try {
          const before = R.effortStatus(s, ctx);
          const requested = (params.level ?? "").trim().toLowerCase();
          if (!requested) return R.reply(JSON.stringify(before, null, 2));
          if (!before.enabled)
            return R.reply("Effort control is off. Only the user can enable it with /freehand effort <ceiling>.");
          if (!isEffort(requested) || !allowedEfforts(ctx, before.ceiling).includes(requested))
            return R.reply(
              JSON.stringify(
                { changed: false, reason: "Level is not supported or exceeds the user ceiling", ...before },
                null,
                2,
              ),
            );
          if (!isEffort(before.current))
            return R.reply(
              JSON.stringify(
                { changed: false, reason: "Current concrete effort unavailable; leave OMP in control", ...before },
                null,
                2,
              ),
            );
          if (requested === before.current)
            return R.reply(
              JSON.stringify({ changed: false, reason: "Already at requested level", ...before }, null, 2),
            );
          // The host applies effort via session.setThinkingLevel(level), with persist=false by default.
          pi.setThinkingLevel(requested);
          const after = R.effortStatus(s, ctx);
          if (after.current !== requested) {
            // Never claim a requested setting was applied when the host clamps/declines it.
            // If an unexpected value was selected, restore the previous concrete level.
            if (after.current !== before.current && after.model === before.model) pi.setThinkingLevel(before.current);
            return R.reply(
              JSON.stringify(
                {
                  changed: false,
                  reason:
                    "Host did not realize requested effort; attempted to restore previous concrete level if needed",
                  requested,
                  previous: before.current,
                  ...R.effortStatus(s, ctx),
                },
                null,
                2,
              ),
            );
          }
          return R.reply(
            JSON.stringify(
              {
                changed: true,
                previous: before.current,
                requested,
                ...after,
                note: "For subsequent requests; no extra inference triggered by the extension.",
              },
              null,
              2,
            ),
          );
        } catch (e) {
          return R.reply(`Effort operation failed: ${String(e)}. Check current level with the native OMP selector.`);
        }
      }
      return UNHANDLED;
    };
    const handlePromptInfo = async (ec: ExecCtx) => {
      const { s, ctx, params } = ec;
      if (params.action === "prompt")
        return R.reply(
          JSON.stringify(
            R.rt(s).descriptive ?? s.promptReport ?? { promptMode: s.promptMode, status: "not-prepared-yet" },
            null,
            2,
          ),
        );
      if (params.action === "breakdown") return R.reply(JSON.stringify(await breakdown(ctx), null, 2));

      return UNHANDLED;
    };
    const handleBranchActions = async (ec: FullExecCtx) => {
      const { s, ctx, params, signal, offset, branch, savedEdits, edits } = ec;
      if (params.action === "history")
        return R.reply(JSON.stringify(historySearch(branch, params.query, offset, signal), null, 2));
      if (params.action === "groups")
        return R.reply(
          JSON.stringify(contextGroups(s, branch, edits, params.query, params.id, offset, signal), null, 2),
        );
      if (params.action === "assistant_inspect") {
        if (signal?.aborted) return R.reply("Cancelled.");
        return R.reply(JSON.stringify(assistantInspect(s, ctx, savedEdits, offset), null, 2));
      }
      if (params.action === "output") {
        if (signal?.aborted) return R.reply("Cancelled.");
        return R.reply(JSON.stringify(outputDiscovery(s, branch, params.id, params.ids, signal), null, 2));
      }
      if (params.action === "archive" || params.action === "cache") {
        if (signal?.aborted) return R.reply("Cancelled.");
        return R.reply(
          JSON.stringify(
            params.action === "archive"
              ? archivedResults(s, branch, params.query, offset, signal)
              : cacheAwareness(s, branch, ctx, edits, params.id, params.ids),
            null,
            2,
          ),
        );
      }
      if (params.action.startsWith("transcript_")) {
        if (s.editsPaused && params.action !== "transcript_discard")
          return R.reply("Context edits are paused by the user. /freehand edits resume re-enables them.");
        if (signal?.aborted) return R.reply("Cancelled.");
        if (s.transcriptBusy) return R.reply("A transcript operation is already in progress.");
        s.transcriptBusy = true;
        try {
          if (params.action === "transcript_export") {
            // query and offset are scoped to other actions. Ignore them here,
            // even if the provider populates them; exact IDs and unique prefixes are accepted.
            const selector = normalizeIdSelector(params.id, params.ids);
            const candidates = [
              ...new Set([...eligible(s).map((m) => m.toolCallId), ...s.active.map((m) => m.toolCallId)]),
            ];
            const resolveSelectorId = (raw: string) => {
              const r = resolveToolCallId(raw, candidates);
              if (!r.ok && r.reason === "ambiguous")
                throw new Error("Ambiguous ID prefix; supply a longer prefix or full ID from inspect.");
              return r.ok ? r.id : raw.trim();
            };
            let id = params.id;
            let ids = params.ids;
            if (selector.ok && selector.kind === "single") id = resolveSelectorId(selector.id);
            else if (selector.ok && selector.kind === "many")
              ids = (selector.ids as string[]).map((v) =>
                typeof v === "string" && v.trim() ? resolveSelectorId(v) : v,
              );
            return R.reply(JSON.stringify(exportTranscript(s, edits, id, ids), null, 2));
          }
          if (params.action === "transcript_discard") return R.reply(JSON.stringify(discardTranscript(s)));
          const changes = prepareTranscriptEdits(s, edits);
          if (signal?.aborted) return R.reply("Cancelled; no changes committed.");
          if (changes.length) {
            await pi.appendEntry(BATCH_ENTRY, { edits: changes });
            const set = (s.editedIds ??= new Set());
            for (const c of changes) {
              if (c.replacement === null) set.delete(c.id);
              else set.add(c.id);
            }
          }
          // Cleanup failure must not misreport an already committed batch as failed.
          let cleanup: unknown;
          try {
            cleanup = discardTranscript(s);
          } catch (e) {
            cleanup = { warning: String(e) };
          }
          return R.reply(
            JSON.stringify(
              {
                applied: changes.length,
                ids: changes.map((c) => c.id),
                cleanup,
                note: "Validated as one batch; original history preserved. Changes affect subsequent requests only.",
              },
              null,
              2,
            ),
          );
        } catch (e) {
          return R.reply(`Transcript operation failed: ${String(e)}`);
        } finally {
          s.transcriptBusy = false;
        }
      }
      return UNHANDLED;
    };
    const handleInspectMeter = async (ec: FullExecCtx) => {
      const { s, ctx, params, signal, offset, branch, savedEdits, edits } = ec;
      if (params.action === "inspect" || params.action === "meter") {
        const editableIds = new Set(s.editsPaused ? [] : droppableEligible(s).map((m) => m.toolCallId));
        type Row = {
          id: string;
          tool: string;
          chars: number;
          visibleChars: number;
          edited: boolean;
          savedEdit: boolean;
          editable: boolean;
          preview: string;
          nonTextBlocks?: number;
          mediaBytes?: number;
        };
        const rows: Row[] = s.active
          .map((m) => {
            const text = textOf(m);
            const editedText = edits.get(m.toolCallId);
            const nonTextBlocks = nonTextBlockCount(m);
            return {
              id: m.toolCallId,
              tool: m.toolName,
              chars: text.length,
              visibleChars: editedText?.length ?? text.length,
              edited: edits.has(m.toolCallId),
              savedEdit: savedEdits.has(m.toolCallId),
              editable: editableIds.has(m.toolCallId),
              preview: previewOf(editedText ?? text, 64),
              ...(nonTextBlocks > 0
                ? {
                    nonTextBlocks,
                    mediaBytes: edits.has(m.toolCallId) ? 0 : mediaBytesEstimate(m),
                  }
                : {}),
            };
          })
          .sort((a, b) => b.visibleChars + (b.mediaBytes ?? 0) - (a.visibleChars + (a.mediaBytes ?? 0)));
        const estimatedTextCharsRemoved = rows.reduce((n, r) => n + r.chars - r.visibleChars, 0);
        if (params.action === "inspect") {
          const compact = typeof params.level === "string" && params.level.trim().toLowerCase() === "compact";
          const requestedPageSize =
            Number.isFinite(params.pageSize) && params.pageSize! > 0 ? Math.floor(params.pageSize!) : null;
          const pageSize =
            requestedPageSize === null ? (compact ? 15 : 25) : Math.min(50, Math.max(1, requestedPageSize));
          // A handle printed here must also work for actions that look beyond active context.
          const ids = resultIds(s.active, branch, savedEdits.keys());
          function* inspectRows() {
            for (const r of rows.slice(offset, offset + pageSize)) {
              const shortId = shortIdOf(r.id, ids);
              yield {
                id: r.id,
                ...(shortId !== r.id ? { shortId } : {}),
                tool: r.tool,
                chars: r.chars,
                ...(r.visibleChars !== r.chars ? { visibleChars: r.visibleChars } : {}),
                ...(r.edited ? { edited: true } : {}),
                ...(r.savedEdit ? { savedEdit: true } : {}),
                ...(r.editable ? {} : { editable: false }),
                preview: r.preview,
                ...(r.nonTextBlocks !== undefined ? { nonTextBlocks: r.nonTextBlocks, mediaBytes: r.mediaBytes } : {}),
              };
            }
          }
          const rawReport = await R.reclaimableReport(ctx, s, edits);
          const reclaimable = compact
            ? {
                eligibleCount: rawReport.eligibleCount,
                reclaimableChars: rawReport.reclaimableChars,
                reclaimableTokens: rawReport.reclaimableTokens,
                tailTokens: rawReport.tailTokens,
              }
            : withoutEconomicsScope(rawReport);
          const savedAssistant = [...savedEdits.keys()].filter((id) => ASSISTANT_ID.test(id)).length;
          const assistantEnabled = assistantAllowed(s, ctx);
          const payload = {
            profile: s.profile,
            contextEdits: { mode: s.editsPaused ? "paused" : "active", saved: savedEdits.size },
            context: await ctx.getContextUsage?.(),
            reclaimable,
            estimatedTextCharsRemoved,
            ...(assistantEnabled || savedAssistant > 0
              ? { assistantEdits: { enabled: assistantEnabled, saved: savedAssistant } }
              : {}),
            total: rows.length,
            offset,
            pageSize,
            note: "Use action=meter for full prompt, effort, usage, and resource telemetry.",
          };
          return R.reply(inspectJsonPage(payload, inspectRows()));
        }
        return R.reply(
          JSON.stringify(
            {
              profile: s.profile,
              contextEdits: { mode: s.editsPaused ? "paused" : "active", saved: savedEdits.size },
              prompt: s.promptReport ?? null,
              context: await ctx.getContextUsage?.(),
              effort: R.effortStatus(s, ctx),
              usage: usageFrom(branch),
              resources: resourceLedger(ctx),
              treeResources: treeResources(ctx, signal, offset),
              nativeContext: R.nativeContextStatus(s, ctx),
              liveUsage: liveReport(s),
              elapsedSinceLoadSeconds: Math.round((Date.now() - s.started) / 1000),
              usageScope:
                "usage is assistant-only on current branch; resources is the separate native indexed session ledger; treeResources is an alternative call-record view. Never add these views. Context is OMP's estimate, not exact post-edit wire tokens.",
              estimatedTextCharsRemoved,
              assistantEdits: {
                enabled: assistantAllowed(s, ctx),
                saved: [...savedEdits.keys()].filter((id) => ASSISTANT_ID.test(id)).length,
                estimatedTextCharsRemoved:
                  assistantAllowed(s, ctx) && !s.editsPaused && s.assistantReplay?.status !== "size-guard-bypassed"
                    ? (s.assistantRows ?? []).reduce(
                        (n, r) => n + Math.max(0, r.text.length - (edits.get(r.id)?.length ?? r.text.length)),
                        0,
                      )
                    : 0,
              },
            },
            null,
            2,
          ),
        );
      }
      return UNHANDLED;
    };
    const handleResetRestore = async (ec: FullExecCtx) => {
      const { s, params, branch, savedEdits } = ec;
      if (s.transcriptBusy && ["shorten", "drop", "restore", "reset"].includes(params.action))
        return R.reply("A context edit operation is in progress; retry afterward.");
      if (s.editsPaused && ["shorten", "drop"].includes(params.action))
        return R.reply("Context edits are paused by the user. /freehand edits resume re-enables them.");
      if (params.action === "reset" || params.action === "restore") {
        // Reset and multi-restore are one journal transaction. They remain available
        // when the overlay is paused, and never restore compacted-away messages.
        let ids: string[];
        if (params.action === "reset") ids = [...savedEdits.keys()];
        else {
          const sel = normalizeIdSelector(params.id, params.ids);
          if (!sel.ok || sel.kind === "none") return R.reply("Supply id or 1–100 distinct exact IDs, not both.");
          const restoreCandidates = resultIds(s.active, branch, savedEdits.keys());
          if (sel.kind === "single") {
            const resolved = resolveToolCallId(sel.id, restoreCandidates);
            if (!resolved.ok) {
              if (resolved.reason === "ambiguous")
                return R.reply("Ambiguous ID prefix; supply a longer prefix or full ID from inspect.");
              return R.reply("No edit for one or more selected IDs; nothing restored.");
            }
            ids = [resolved.id];
          } else {
            const many = sel.ids;
            if (
              many.length > 100 ||
              many.some((x) => typeof x !== "string" || !x.trim()) ||
              new Set(many).size !== many.length
            )
              return R.reply("Supply id or 1–100 distinct exact IDs, not both.");
            const resolvedIds: string[] = [];
            for (const raw of many as string[]) {
              const resolved = resolveToolCallId(raw, restoreCandidates);
              if (!resolved.ok) {
                if (resolved.reason === "ambiguous")
                  return R.reply("Ambiguous ID prefix; supply a longer prefix or full ID from inspect.");
                return R.reply("No edit for one or more selected IDs; nothing restored.");
              }
              if (!resolvedIds.includes(resolved.id)) resolvedIds.push(resolved.id);
            }
            ids = resolvedIds;
          }
          if (ids.some((id) => !savedEdits.has(id)))
            return R.reply("No edit for one or more selected IDs; nothing restored.");
        }
        if (!ids.length) return R.reply("No saved edits on current branch.");
        s.transcriptBusy = true;
        try {
          if (s.transcript) discardTranscript(s);
          await pi.appendEntry(BATCH_ENTRY, { edits: ids.map((id) => ({ id, replacement: null }) satisfies Edit) });
          for (const id of ids) s.editedIds?.delete(id);
          return R.reply(
            `Cleared ${ids.length} edits on current branch. Originals are visible if still in active context; compacted-away messages are not reinserted.`,
          );
        } finally {
          s.transcriptBusy = false;
        }
      }
      return UNHANDLED;
    };
    const handleBatchDrop = async (ec: FullExecCtx) => {
      const { s, params, branch, savedEdits, edits } = ec;
      if (params.action === "drop" && Array.isArray(params.ids) && params.ids.length) {
        const sel = normalizeIdSelector(params.id, params.ids);
        if (!sel.ok) return R.reply("Supply id or ids, not both.");
        const ids = params.ids;
        if (ids.length > 100 || ids.some((x) => typeof x !== "string" || !x.trim()) || new Set(ids).size !== ids.length)
          return R.reply("Supply 1–100 distinct exact IDs.");
        // Apply every applicable ID in one journal entry; report the rest by reason.
        const active = new Map(s.active.map((m) => [m.toolCallId, m]));
        const activeIds = [...active.keys()];
        const droppableNow = new Set(droppableEligible(s));
        const resultCounts = new Map<string, number>();
        for (const e of branch.filter(isMessageEntry))
          resultCounts.set(e.message.toolCallId, (resultCounts.get(e.message.toolCallId) ?? 0) + 1);
        const applicable: string[] = [];
        const skipped: Record<string, number> = {};
        const resolvedSeen = new Set<string>();
        let droppedTokens = 0;
        for (const raw of ids) {
          const rawId = raw.trim();
          const resolved = resolveToolCallId(rawId, activeIds);
          let id = rawId;
          let skip: string | null = null;
          if (ASSISTANT_ID.test(rawId)) skip = "assistant";
          else if (resolved.ok) {
            id = resolved.id;
            if (resolvedSeen.has(id)) skip = "duplicate";
            else resolvedSeen.add(id);
          } else if (resolved.reason === "ambiguous") skip = "ambiguous";
          else if (resolved.reason === "not-found") skip = "not-found";
          const current = active.get(id);
          const isMedia = current ? !textOnly(current) && hasImageBlock(current) : false;
          const currentVisible = edits.get(id) ?? (current ? textOf(current) : "");
          const marker = markerFor(id);
          if (!skip) {
            if (!current || !droppableNow.has(current) || (resultCounts.get(id) ?? 0) > 1) skip = "not-eligible";
            else if (savedEdits.has(id) && currentVisible === marker) skip = "already-edited";
            else if (!isMedia && !savedEdits.has(id) && currentVisible.length <= 120) skip = "too-small";
            else if (!isMedia && marker.length >= currentVisible.length) skip = "would-not-reduce";
            else if (isMedia && savedEdits.has(id) && marker.length >= currentVisible.length) skip = "would-not-reduce";
          }
          if (skip) {
            skipped[skip] = (skipped[skip] ?? 0) + 1;
            continue;
          }
          applicable.push(id);
          const mediaTokens = isMedia && !savedEdits.has(id) ? Math.ceil(mediaBytesEstimate(current!) / 4) : 0;
          droppedTokens += Math.max(0, textTokens(currentVisible) - textTokens(marker)) + mediaTokens;
        }
        const label: Record<string, string> = {
          assistant: "assistant message",
          "not-found": "not found",
          "not-eligible": "not eligible",
          "already-edited": "already edited",
          "too-small": "too small",
          "would-not-reduce": "would not reduce",
          ambiguous: "ambiguous prefix",
          duplicate: "duplicate ID",
        };
        const skippedCount = ids.length - applicable.length;
        const skippedText = Object.entries(skipped)
          .map(([reason, count]) => `${count} ${label[reason]}`)
          .join(", ");
        if (!applicable.length)
          return R.reply(
            `Nothing dropped; skipped ${skippedCount}: ${skippedText}.${skipped.assistant ? " Assistant messages do not support drop; use shorten, recall or restore." : ""}`,
          );
        s.transcriptBusy = true;
        try {
          if (s.transcript) discardTranscript(s);
          await pi.appendEntry(BATCH_ENTRY, {
            edits: applicable.map((id) => ({ id, replacement: markerFor(id) }) satisfies Edit),
          });
          const set = (s.editedIds ??= new Set());
          for (const id of applicable) set.add(id);
          const dropped = `${applicable.length} ${applicable.length === 1 ? "result" : "results"}`;
          const skip = skippedCount ? `; skipped ${skippedCount}: ${skippedText}` : "";
          const timingNotice =
            s.editTiming === "cache-aware"
              ? " Edit timing is cache-aware, so the drop reaches the model once the cache is cold or it pays back its cache rebuild; the meter reports a held edit."
              : s.editTiming === "cold-only"
                ? " Edit timing is cold-only, so it reaches the model once the cache is cold or pressure reaches the threshold; the meter reports a held edit."
                : "";
          return R.reply(`Dropped ${dropped} (≈${formatTokenCount(droppedTokens)} tokens)${skip}.${timingNotice}`);
        } finally {
          s.transcriptBusy = false;
        }
      }
      return UNHANDLED;
    };
    const handleSingleEdit = async (ec: FullExecCtx) => {
      const { s, ctx, params, offset, branch, savedEdits, edits } = ec;
      let id = typeof params.id === "string" ? params.id.trim() : "";
      if (!id) return R.reply("Provide a tool result ID from inspect.");
      if (ASSISTANT_ID.test(id)) {
        const originals = recordedAssistants(branch);
        const row = [...originals.values()].find((r) => r.id === id);
        if (!row)
          return R.reply("Assistant ID is missing, ambiguous, or no longer matches the recorded unsigned text.");
        if (params.action === "recall") {
          if (typeof params.query === "string" && params.query.trim())
            return R.reply(
              JSON.stringify(
                {
                  ...searchRecordedText(row.text, params.query, offset),
                  scope: "Recorded unsigned assistant text only; offset counts matching lines.",
                },
                null,
                2,
              ),
            );
          const start = Math.min(offset, row.text.length),
            end = Math.min(start + 12000, row.text.length);
          return R.reply(
            `Original assistant text: chars [${start}, ${end}) of ${row.text.length}; returned=${end - start}; nextOffset=${end < row.text.length ? end : "none"}.\n${row.text.slice(start, end)}`,
          );
        }
        if (params.action !== "shorten")
          return R.reply("Assistant messages support shorten, recall and restore only; no drop or transcript export.");
        if (!assistantAllowed(s, ctx))
          return R.reply(
            "Assistant editing is off or unsupported for this model. User may enable /freehand assistant on for the active model/API.",
          );
        const current = s.assistantRows?.find((r) => r.id === id && r.fingerprint === row.fingerprint);
        if (!current) return R.reply("Choose an active eligible historical assistant message from assistant_inspect.");
        if (Array.isArray(params.ids) && params.ids.length > 0)
          return R.reply("Assistant shorten requires one exact id.");
        const summary = params.summary?.trim() ?? "";
        if (!summary) return R.reply("Provide a nonempty faithful summary.");
        const replacement = `${markerFor(id)}\n${summary}`;
        if (replacement.length >= (edits.get(id)?.length ?? row.text.length))
          return R.reply("Replacement would not reduce visible text.");
        s.transcriptBusy = true;
        try {
          if (s.transcript) discardTranscript(s);
          await pi.appendEntry(ENTRY, { id, replacement } satisfies Edit);
          return R.reply(
            "Saved assistant text overlay for subsequent requests; original branch history unchanged. Provider replay compatibility is experimental; inspect assistant_inspect after the next request for guard/recovery status. Native context_notes/new_context is an alternative if available.",
          );
        } finally {
          s.transcriptBusy = false;
        }
      }
      const resolved = resolveToolCallId(id, resultIds(s.active, branch));
      if (!resolved.ok && resolved.reason === "ambiguous")
        return R.reply("Ambiguous ID prefix; supply a longer prefix or full ID from inspect.");
      if (resolved.ok) id = resolved.id;
      const current = s.active.find((m) => m.toolCallId === id);
      const originals = branch.filter(isMessageEntry).flatMap((e) => (e.message.toolCallId === id ? [e.message] : []));
      const original = originals[0];
      if (params.action === "recall") {
        if (originals.length > 1 || s.active.filter((m) => m.toolCallId === id).length > 1)
          return R.reply("Ambiguous result ID; recall refused.");
        const m = original ?? current;
        if (!m) return R.reply("Result not found on current branch.");
        const full = textOf(m);
        if (typeof params.query === "string" && params.query.trim()) {
          if (!textOnly(m))
            return R.reply("Search recall requires a recorded text-only result. Omit query for ordinary recall.");
          return R.reply(JSON.stringify(searchRecordedText(full, params.query, offset), null, 2));
        }
        const start = Math.min(offset, full.length),
          end = Math.min(start + 12000, full.length);
        return R.reply(
          `Original text: chars [${start}, ${end}) of ${full.length}; returned=${end - start}; nextOffset=${end < full.length ? end : "none"}; non-text blocks not returned.\n${full.slice(start, end)}`,
        );
      }
      const currentEligible =
        current !== undefined &&
        (params.action === "drop" ? droppableEligible(s).includes(current) : eligible(s).includes(current));
      if (!current || !currentEligible || originals.length > 1)
        return R.reply(
          params.action === "drop"
            ? "Choose an active droppable tool result with an unambiguous ID."
            : "Choose an active text-only tool result with an unambiguous ID.",
        );
      const marker = markerFor(id);
      const summary = params.summary?.trim() ?? "";
      if (params.action === "shorten" && !summary) return R.reply("Provide a nonempty summary.");
      const replacement = params.action === "drop" ? marker : `${marker}\n${summary}`;
      const currentVisible = edits.get(id) ?? textOf(current);
      if (params.action === "drop" && savedEdits.has(id) && currentVisible === marker)
        return R.reply("Result is already dropped; use restore or reset to reverse.");
      const isMediaDrop =
        params.action === "drop" && !savedEdits.has(id) && !textOnly(current) && hasImageBlock(current);
      if (!isMediaDrop && replacement.length >= currentVisible.length)
        return R.reply("Replacement would not reduce visible text.");
      s.transcriptBusy = true;
      try {
        if (s.transcript) discardTranscript(s);
        await pi.appendEntry(ENTRY, { id, replacement } satisfies Edit);
        (s.editedIds ??= new Set()).add(id);
        return R.reply(
          s.editTiming === "cache-aware"
            ? "Saved; raw history and tool pairing preserved. Edit timing is cache-aware, so it reaches the model once the cache is cold or the edit pays back its cache rebuild; the meter reports a held edit."
            : s.editTiming === "cold-only"
              ? "Saved; raw history and tool pairing preserved. Edit timing is cold-only, so it reaches the model once the cache is cold or pressure reaches the threshold; the meter reports a held edit."
              : "Saved for subsequent requests; raw history and tool pairing preserved.",
        );
      } finally {
        s.transcriptBusy = false;
      }
    };
    pi.registerTool({
      name: TOOL,
      label: "Freehand Context",
      loadMode: R.registeredLoadMode,
      description:
        'Freehand context controls; keeping stale output trimmed is the model\'s job, in one batch when a [Freehand context] reminder or alerted [FH pulse] appears. The actions work as CLI subcommands (freehand_context inspect --level compact; freehand_context drop --ids <id|shortId>...) or as native tool parameters (action with id/ids/summary). inspect writes JSON to stdout: results[] rows carry id, optional shortId, tool, chars, optional mediaBytes, preview, plus reclaimable; pipe stdout to jq, not awk, even when the host display compacts it. pageSize caps rows (1–50; default 25, 15 with level="compact"); use nextOffset for the next page. After a [FH pulse] inspect when candidates are unclear; drop only strict stale IDs (1–100 per batch), shorten to keep useful evidence, and recall before re-running a tool. drop/shorten/recall/restore accept full IDs or unambiguous shortId prefixes (>=6 chars). history/groups locate old results; output/archive/cache recover records; restore/reset reverse edits. pulse/meter report resources; models/effort/tools expose capabilities. help (query=topic or action) has details, including batch edits. Edits may affect cache; unknown usage is not zero. Preserve user/project constraints; delegate when useful.',
      parameters: z.object({
        action: z.enum([
          "inspect",
          "assistant_inspect",
          "archive",
          "cache",
          "output",
          "meter",
          "breakdown",
          "shorten",
          "drop",
          "recall",
          "restore",
          "reset",
          "prompt",
          "transcript_export",
          "transcript_apply",
          "transcript_discard",
          "effort",
          "models",
          "tools",
          "help",
          "pulse",
          "history",
          "groups",
        ]),
        id: z.string().optional(),
        ids: z.array(z.string()).optional(),
        summary: z.string().optional(),
        offset: z.number().optional(),
        query: z.string().optional(),
        level: z.string().optional(),
        pageSize: z.number().optional(),
      }),
      async execute(_id: string, params: ToolParams, signal: AbortSignal | undefined, _update: unknown, ctx: HookCtx) {
        const s = get(ctx);
        if (!s || s.profile === "off") return R.reply("Freehand is disabled for this agent.");
        s.perf ??= {
          promptHits: 0,
          promptMisses: 0,
          promptBypasses: 0,
          contextScans: 0,
          contextMessages: 0,
          branchEntries: 0,
        };
        (s.perf.actions ??= {})[params.action] = (s.perf.actions[params.action] ?? 0) + 1;
        s.perf.lastAction = params.action;
        s.perf.lastActionTurn = s.observedTurns;
        const offset = Number.isFinite(params.offset) ? Math.max(0, Math.floor(params.offset!)) : 0;
        const ec = { s, ctx, params, signal, offset };
        const r1 = await handleInfoActions(ec);
        if (r1 !== UNHANDLED) return r1;
        const r2 = await handleEffort(ec);
        if (r2 !== UNHANDLED) return r2;
        const r3 = await handlePromptInfo(ec);
        if (r3 !== UNHANDLED) return r3;
        const branch = ctx.sessionManager.getBranch();
        const savedEdits = readEdits(branch);
        const edits = s.editsPaused
          ? new Map<string, string>()
          : new Map([...savedEdits].filter(([id]) => !s.ambiguousIds?.has(id)));
        const full = { ...ec, branch, savedEdits, edits };
        const r4 = await handleBranchActions(full);
        if (r4 !== UNHANDLED) return r4;
        const r5 = await handleInspectMeter(full);
        if (r5 !== UNHANDLED) return r5;
        if (signal?.aborted) return R.reply("Cancelled.");
        const r6 = await handleResetRestore(full);
        if (r6 !== UNHANDLED) return r6;
        const r7 = await handleBatchDrop(full);
        if (r7 !== UNHANDLED) return r7;
        return handleSingleEdit(full);
      },
    });
    R.registered = true;
  }
  return { register };
}
