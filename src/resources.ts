import { lstatSync, readdirSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { join, isAbsolute } from "node:path";

import { finite, normalizeUsage, modelKey } from "./common.ts";
import type { State } from "./common.ts";
import { eligible, isResult, markerFor, replayBytes, textOf } from "./context.ts";
import {
  adaptiveCleanupThreshold,
  assessCleanupEconomics,
  CLEANUP_MIN_TOKENS,
  countRecordedRequests,
  paybackPhrase,
  textTokens,
} from "./context-economics.ts";
import type { CleanupEconomics } from "./context-economics.ts";
import { formatCount, formatDollars, formatTokenCount } from "./format.ts";

export function usageFrom(branch: readonly any[]) {
  const total = {
    calls: 0,
    reportedCalls: 0,
    partialCalls: 0,
    unknownCalls: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reportedCostUSD: 0,
  };
  const coverage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reportedCostUSD: 0 };
  for (const e of branch) {
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    total.calls++;
    const { quality, usage } = normalizeUsage(e.message.usage);
    if (quality === "reported") total.reportedCalls++;
    else if (quality === "partial") total.partialCalls++;
    else total.unknownCalls++;
    if (!usage || quality === "zero-or-unreported" || quality === "missing") continue;
    for (const k of ["input", "output", "cacheRead", "cacheWrite", "reportedCostUSD"] as const) {
      if (usage[k] !== null) {
        total[k] += usage[k]!;
        coverage[k]++;
      }
    }
  }
  return {
    ...total,
    input: coverage.input ? total.input : null,
    output: coverage.output ? total.output : null,
    cacheRead: coverage.cacheRead ? total.cacheRead : null,
    cacheWrite: coverage.cacheWrite ? total.cacheWrite : null,
    reportedCostUSD: coverage.reportedCostUSD ? total.reportedCostUSD : null,
    coverage,
    scope: "Sum of available recorded values only. Unknown and missing calls are excluded; not total actual spend.",
  };
}

// Read only OMP's indexed session ledger. This is a different scope from
// usageFrom(branch): never add the two. The host includes completed task
// aggregates in cost; subtract that subset to report own/auxiliary cost.
// The live subagent tree, unreported provider calls and external billing are
// not available from this facade. Do not recursively sum task details.
export function resourceLedger(ctx: any) {
  const unavailable = (reason: string) => ({
    status: "unavailable",
    reason,
    coverage: "unknown",
    scope: "Native indexed session entries only; not a billing ledger.",
  });
  try {
    if (typeof ctx.sessionManager?.getUsageStatistics !== "function")
      return unavailable("Host does not expose getUsageStatistics");
    const raw = ctx.sessionManager.getUsageStatistics();
    if (!raw || typeof raw !== "object") return unavailable("No native usage snapshot");
    const recordedCost = finite(raw.cost),
      taskCost = finite(raw.subagentCost);
    // Permit only negligible floating-point error, never invent a split.
    const tolerance = recordedCost === null ? 0 : Math.max(1e-12, recordedCost * 1e-12);
    const split = recordedCost !== null && taskCost !== null && taskCost <= recordedCost + tolerance;
    const own = split ? Math.max(0, recordedCost! - taskCost!) : null;
    const tokens = {
      input: finite(raw.input),
      output: finite(raw.output),
      cacheRead: finite(raw.cacheRead),
      cacheWrite: finite(raw.cacheWrite),
      total: finite(raw.totalTokens),
    };
    const orchestration = {
      input: finite(raw.orchestrationInput),
      output: finite(raw.orchestrationOutput),
      cacheRead: finite(raw.orchestrationCacheRead),
    };
    const denominator =
      tokens.input !== null && tokens.cacheRead !== null && tokens.cacheWrite !== null
        ? tokens.input + tokens.cacheRead + tokens.cacheWrite
        : null;
    const cachedInputShare =
      denominator !== null && Number.isFinite(denominator) && denominator > 0 ? tokens.cacheRead! / denominator : null;
    const status =
      recordedCost === null || !split || Object.values(tokens).some((v) => v === null)
        ? "partial"
        : Object.values(tokens).every((v) => v === 0) && recordedCost === 0
          ? "zero-or-unreported"
          : "recorded";
    return {
      status,
      coverage: "incomplete-or-unknown",
      scope:
        "All entries indexed by the current session manager (not just active branch); includes assistant/model_usage and persisted task aggregate usage. In-flight or unpersisted subagents and auxiliary work can be absent; inherited entries depend on native fork accounting.",
      recordedUSD: { total: recordedCost, ownAndAuxiliary: own, taskResults: split ? taskCost : null },
      recordedTokens: tokens,
      orchestrationTokens: orchestration,
      recordedCachedInputShare: cachedInputShare,
      recordedPremiumRequests: finite(raw.premiumRequests),
      ownAIU: { nano: finite(raw.aiuNano), unknownCalls: finite(raw.aiuUnknownCalls) },
      note: "Native counters, not actual billing or a complete tree total. Zero can mean no recorded usage, missing telemetry or zero catalog cost. Task result cost is already included in total; do not add again. Do not add branch usage, live samples, orchestration tokens or AI credits to these totals. Cache share is cacheRead/(input+cacheRead+cacheWrite), not a provider cache-hit guarantee.",
    };
  } catch {
    return unavailable("Native usage snapshot failed");
  }
}
// On-demand alternative ledger: count call records, NEVER copied task aggregates.
// Only link task child journals whose persisted parentToolCallId belongs to a
// task call in the root or an already linked child. No global session scan.
const TREE_FILE_LIMIT = 128,
  TREE_FILE_BYTES = 8 * 1024 * 1024,
  TREE_TOTAL_BYTES = 32 * 1024 * 1024;
export function treeResources(ctx: any, signal?: AbortSignal, childOffset = 0) {
  const unavailable = (reason: string) => ({
    status: "unavailable",
    coverage: "unknown",
    reason,
    note: "Separate call-record view; do not add to resources or usage.",
  });
  try {
    if (ctx.agent?.kind !== "main") return unavailable("Main agent only");
    const sm = ctx.sessionManager;
    const rootFile = sm?.getSessionFile?.(),
      rootHeader = sm?.getHeader?.(),
      rootEntries = sm?.getEntries?.();
    if (
      typeof rootFile !== "string" ||
      !isAbsolute(rootFile) ||
      !rootFile.endsWith(".jsonl") ||
      rootHeader?.type !== "session" ||
      typeof rootHeader.id !== "string" ||
      rootHeader.id !== sm.getSessionId() ||
      !Array.isArray(rootEntries)
    )
      return unavailable("Persisted root session and indexed entries required");
    if (signal?.aborted) return unavailable("Cancelled");
    const rootDir = rootFile.slice(0, -6);
    const stats = {
      filesExamined: 0,
      bytesRead: 0,
      linkedSessions: 0,
      unlinkedJournals: 0,
      skippedFiles: 0,
      duplicateSessions: 0,
      invalidRecords: 0,
      limitsReached: false,
      titleSlots: 0,
      taskForkHeaders: 0,
      rejectedHeader: 0,
      rejectedTitleSlot: 0,
      rejectedFork: 0,
      missingParentLink: 0,
      conflictingParentLink: 0,
      unmatchedParentLink: 0,
    };
    const sum = () => ({
      calls: 0,
      reportedCalls: 0,
      partialCalls: 0,
      unknownCalls: 0,
      known: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reportedCostUSD: 0 },
      fields: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reportedCostUSD: 0 },
    });
    type Sum = ReturnType<typeof sum>;
    const own = sum(),
      children = sum(),
      taskIds = new Set<string>(),
      linkedTaskIds = new Set<string>(),
      sessions = new Set<string>([rootHeader.id]);
    const taskOwners = new Map<string, Set<string>>();
    const childRecords: { sessionId: string; parentTaskCallId: string; parentSessionId: string | null; usage: Sum }[] =
      [];
    function recordTask(id: string, owner: string) {
      taskIds.add(id);
      const owners = taskOwners.get(id) ?? new Set<string>();
      owners.add(owner);
      taskOwners.set(id, owners);
    }
    const fields = ["input", "output", "cacheRead", "cacheWrite", "reportedCostUSD"] as const;
    const afterInherited = (header: any, entries: any[]) => {
      if (header.inheritedThroughEntryId === undefined) return entries;
      if (typeof header.inheritedThroughEntryId !== "string") return null;
      const at = entries.findIndex((e) => e?.id === header.inheritedThroughEntryId);
      return at < 0 ? null : entries.slice(at + 1);
    };
    function accumulate(entries: any[], target: Sum, owner: string) {
      const seen = new Set<string>();
      for (const e of entries) {
        if (!e || typeof e.id !== "string") {
          if (e?.type === "model_usage" || (e?.type === "message" && e.message?.role === "assistant"))
            stats.invalidRecords++;
          continue;
        }
        if (seen.has(e.id)) {
          stats.invalidRecords++;
          continue;
        }
        seen.add(e.id);
        const m = e.type === "message" ? e.message : undefined;
        if (m?.role === "assistant" && Array.isArray(m.content))
          for (const c of m.content)
            if (c?.type === "toolCall" && c.name === "task" && typeof c.id === "string") recordTask(c.id, owner);
        if (m?.role === "toolResult" && m.toolName === "task" && typeof m.toolCallId === "string")
          recordTask(m.toolCallId, owner);
        if (e.type !== "model_usage" && m?.role !== "assistant") continue;
        target.calls++;
        const { quality, usage } = normalizeUsage(e.type === "model_usage" ? e.usage : m.usage);
        if (quality === "reported") target.reportedCalls++;
        else if (quality === "partial") target.partialCalls++;
        else target.unknownCalls++;
        if (!usage || quality === "missing" || quality === "zero-or-unreported") continue;
        for (const k of fields)
          if (usage[k] !== null) {
            target.known[k] += usage[k]!;
            target.fields[k]++;
          }
      }
    }
    const rootRows = afterInherited(rootHeader, rootEntries);
    if (!rootRows) return unavailable("Inherited root boundary unavailable");
    accumulate(rootRows, own, rootHeader.id);
    type Candidate = { file: string; header: any; init: any; rows: any[] };
    let pending: Candidate[] = [];
    const visited = new Set<string>();
    const directories: string[] = [rootDir];
    while (directories.length || pending.length) {
      if (signal?.aborted) return unavailable("Cancelled");
      while (directories.length) {
        const dir = directories.shift()!;
        if (visited.has(dir)) continue;
        visited.add(dir);
        try {
          const ds = lstatSync(dir);
          if (!ds.isDirectory() || ds.isSymbolicLink()) {
            stats.skippedFiles++;
            continue;
          }
          // Do not traverse arbitrary artifact directories, only a linked journal's stem.
          const entries = readdirSync(dir, { withFileTypes: true });
          for (const item of entries) {
            if (!item.name.endsWith(".jsonl")) continue;
            if (stats.filesExamined >= TREE_FILE_LIMIT || stats.bytesRead >= TREE_TOTAL_BYTES) {
              stats.limitsReached = true;
              break;
            }
            stats.filesExamined++;
            if (!item.isFile() || item.isSymbolicLink()) {
              stats.skippedFiles++;
              continue;
            }
            const file = join(dir, item.name);
            try {
              const st = lstatSync(file);
              if (
                !st.isFile() ||
                st.isSymbolicLink() ||
                st.size > TREE_FILE_BYTES ||
                stats.bytesRead + st.size > TREE_TOTAL_BYTES
              ) {
                stats.skippedFiles++;
                if (st.size > TREE_FILE_BYTES || stats.bytesRead + st.size > TREE_TOTAL_BYTES)
                  stats.limitsReached = true;
                continue;
              }
              // Read at most the observed size; no follow-up reads of a growing file.
              const fd = openSync(file, "r");
              let bytes = 0;
              const buf = Buffer.alloc(st.size);
              try {
                const actual = fstatSync(fd);
                if (!actual.isFile() || actual.size !== st.size || actual.ino !== st.ino || actual.dev !== st.dev) {
                  stats.skippedFiles++;
                  continue;
                }
                while (bytes < buf.length) {
                  const n = readSync(fd, buf, bytes, buf.length - bytes, null);
                  if (!n) break;
                  bytes += n;
                }
              } finally {
                closeSync(fd);
              }
              stats.bytesRead += bytes;
              if (bytes !== st.size) {
                stats.skippedFiles++;
                continue;
              }
              const lines = buf
                .toString("utf8", 0, bytes)
                .split(/\r?\n/)
                .filter((l) => l.trim());
              const rows: any[] = [];
              let bad = false;
              for (const line of lines) {
                try {
                  const parsed = JSON.parse(line);
                  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
                    throw new Error("non-object record");
                  rows.push(parsed);
                } catch {
                  bad = true;
                  break;
                }
              }
              if (bad) {
                stats.skippedFiles++;
                continue;
              }
              // The host stores an optional physical title slot BEFORE the
              // logical session header. Validate its shape like the native loader.
              if (rows[0]?.type === "title") {
                const t = rows.shift();
                if (
                  t.v !== 1 ||
                  typeof t.title !== "string" ||
                  typeof t.updatedAt !== "string" ||
                  typeof t.pad !== "string" ||
                  (t.source !== undefined && t.source !== "auto" && t.source !== "user")
                ) {
                  stats.rejectedTitleSlot++;
                  stats.unlinkedJournals++;
                  continue;
                }
                stats.titleSlots++;
              }
              const header = rows.shift();
              if (header?.type !== "session" || typeof header.id !== "string" || !header.id) {
                stats.rejectedHeader++;
                stats.unlinkedJournals++;
                continue;
              }
              // Fresh native task sessions explicitly carry forkTrigger="task".
              // They are not conversation-copy forks. Continue excluding all
              // other fork/continuation kinds; sessions without a fork marker still
              // require an exact recorded parent task call ID.
              if (
                header.continuationOf !== undefined ||
                (header.forkTrigger !== undefined && header.forkTrigger !== "task")
              ) {
                stats.rejectedFork++;
                stats.unlinkedJournals++;
                continue;
              }
              if (header.forkTrigger === "task") stats.taskForkHeaders++;
              const inits = rows.filter(
                (e) =>
                  e?.type === "session_init" && typeof e.parentToolCallId === "string" && e.parentToolCallId.length > 0,
              );
              const linkIds = new Set(inits.map((e) => e.parentToolCallId));
              if (linkIds.size > 1) {
                stats.conflictingParentLink++;
                stats.unlinkedJournals++;
                continue;
              }
              const init = inits.find((e) => typeof e.agent === "string" && e.agent.length > 0);
              if (!init) {
                stats.missingParentLink++;
                stats.unlinkedJournals++;
                continue;
              }
              const eligibleRows = afterInherited(header, rows);
              if (!eligibleRows) {
                stats.skippedFiles++;
                continue;
              }
              // Only a numeric usage projection and task IDs are eventually returned.
              pending.push({ file, header, init, rows: eligibleRows });
            } catch {
              stats.skippedFiles++;
            }
          }
        } catch (e: any) {
          if (e?.code !== "ENOENT") stats.skippedFiles++;
        }
      }
      let linked = false;
      const remaining: Candidate[] = [];
      for (const child of pending) {
        if (!taskIds.has(child.init.parentToolCallId)) {
          remaining.push(child);
          continue;
        }
        if (sessions.has(child.header.id)) {
          stats.duplicateSessions++;
          continue;
        }
        sessions.add(child.header.id);
        linkedTaskIds.add(child.init.parentToolCallId);
        stats.linkedSessions++;
        linked = true;
        const childUsage = sum();
        const parentOwners = taskOwners.get(child.init.parentToolCallId);
        const parentSessionId = parentOwners?.size === 1 ? [...parentOwners][0] : null;
        accumulate(child.rows, childUsage, child.header.id);
        for (const k of fields) {
          children.known[k] += childUsage.known[k];
          children.fields[k] += childUsage.fields[k];
        }
        for (const k of ["calls", "reportedCalls", "partialCalls", "unknownCalls"] as const)
          children[k] += childUsage[k];
        childRecords.push({
          sessionId: child.header.id,
          parentTaskCallId: child.init.parentToolCallId,
          parentSessionId,
          usage: childUsage,
        });
        directories.push(child.file.slice(0, -6));
      }
      pending = remaining;
      if (!linked) {
        stats.unlinkedJournals += pending.length;
        stats.unmatchedParentLink += pending.length;
        break;
      }
    }
    function project(a: Sum) {
      return {
        calls: a.calls,
        reportedCalls: a.reportedCalls,
        partialCalls: a.partialCalls,
        unknownCalls: a.unknownCalls,
        reportedCostUSD: a.fields.reportedCostUSD ? a.known.reportedCostUSD : null,
        recordedTokens: {
          input: a.fields.input ? a.known.input : null,
          output: a.fields.output ? a.known.output : null,
          cacheRead: a.fields.cacheRead ? a.known.cacheRead : null,
          cacheWrite: a.fields.cacheWrite ? a.known.cacheWrite : null,
        },
        fieldCoverage: a.fields,
      };
    }
    const combined = sum();
    for (const k of fields) {
      combined.known[k] = own.known[k] + children.known[k];
      combined.fields[k] = own.fields[k] + children.fields[k];
    }
    for (const k of ["calls", "reportedCalls", "partialCalls", "unknownCalls"] as const)
      combined[k] = own[k] + children[k];
    return {
      status: stats.linkedSessions
        ? "recorded-partial"
        : taskIds.size
          ? "no-linked-child-journals"
          : "no-recorded-task-calls",
      coverage: "incomplete-or-unknown",
      scope:
        "Own assistant/model_usage call records in root indexed entries plus linked task child journals. All task tool-result aggregates excluded, including synchronous ones.",
      ownAndAuxiliary: project(own),
      linkedTaskChildren: project(children),
      combined: project(combined),
      children: childRecords.slice(childOffset, childOffset + 16).map((c) => ({
        sessionId: c.sessionId,
        parentTaskCallId: c.parentTaskCallId,
        parentSessionId: taskOwners.get(c.parentTaskCallId)?.size === 1 ? c.parentSessionId : null,
        usage: project(c.usage),
      })),
      childOffset,
      childTotal: childRecords.length,
      nextChildOffset: childOffset + 16 < childRecords.length ? childOffset + 16 : null,
      diagnostics: {
        ...stats,
        taskCallIds: taskIds.size,
        linkedTaskCallIds: linkedTaskIds.size,
        unmatchedTaskCallIds: taskIds.size - linkedTaskIds.size,
        ambiguousParentTaskIds: [...taskOwners.values()].filter((x) => x.size > 1).length,
      },
      note: "Independent alternative to native resources and branch usage; NEVER add them. Missing/zero-filled usage, unlinked or unpersisted children, eval, advisor journals, forks, evicted files and in-flight calls may be absent. Not actual billing. Files read only on explicit meter or resources tree.",
    };
  } catch {
    return unavailable("Journal accounting failed");
  }
}

// Inexpensive, cumulative native session snapshot; no journal traversal.
// A zero native ledger is not proof of free inference. No wire/cache guarantees.

export type ReclaimableSummary = {
  eligibleCount: number;
  reclaimableChars: number;
  // R: tokens that dropping every candidate removes (candidate text minus its marker).
  reclaimableTokens: number;
  // T: tokens still after the earliest candidate, excluding candidates. Null when not measured.
  tailTokens: number | null;
  top: { id: string; tool: string; chars: number }[];
};
// The context hook's message array and visible edits, per layout, so the tail is
// measured on what the model actually receives. Not stored on State: a WeakMap
// keyed by the layout object is released with that layout.
const contextSources = new WeakMap<object, { messages: readonly unknown[]; edits?: Map<string, string> }>();
export function rememberContextSource(layout: object, messages: readonly unknown[], edits?: Map<string, string>): void {
  contextSources.set(layout, { messages, edits });
}

// The tail is measured only when the candidates are large enough to matter, or when
// the caller asks for it. s.active holds only tool results, so the tail walks every
// active context message after the earliest candidate.
export function reclaimableSummary(
  s: State,
  edits?: Map<string, string>,
  options: { tail?: boolean } = {},
): ReclaimableSummary {
  const rec: ReclaimableSummary = {
    eligibleCount: 0,
    reclaimableChars: 0,
    reclaimableTokens: 0,
    tailTokens: null,
    top: [],
  };
  if (s.editsPaused) return rec;
  const excluded = new Set<number>();
  let earliest: number | null = null;
  for (const m of eligible(s)) {
    if (edits ? edits.has(m.toolCallId) : s.editedIds?.has(m.toolCallId)) continue;
    const text = textOf(m);
    const visible = text.length;
    if (visible <= 120) continue;
    rec.eligibleCount++;
    rec.reclaimableChars += visible;
    rec.reclaimableTokens += Math.max(0, textTokens(text) - textTokens(markerFor(m.toolCallId)));
    rec.top.push({ id: m.toolCallId, tool: m.toolName, chars: visible });
    const positions = s.layout?.positions.get(m.toolCallId);
    if (positions?.length === 1) {
      excluded.add(positions[0]!);
      earliest = earliest === null ? positions[0]! : Math.min(earliest, positions[0]!);
    }
  }
  rec.top = rec.top.sort((a, b) => b.chars - a.chars).slice(0, 4);
  if (earliest !== null && (options.tail === true || rec.reclaimableTokens >= CLEANUP_MIN_TOKENS))
    rec.tailTokens = tailTokensAfter(s, edits, earliest, excluded);
  return rec;
}
function tailTokensAfter(
  s: State,
  edits: Map<string, string> | undefined,
  earliest: number,
  excluded: ReadonlySet<number>,
): number | null {
  const source = s.layout ? contextSources.get(s.layout) : undefined;
  if (!source) return null;
  const visible = edits ?? source.edits;
  let tokens = 0;
  for (let index = earliest + 1; index < source.messages.length; index++) {
    if (excluded.has(index)) continue;
    const message = source.messages[index];
    if (isResult(message) && visible?.has(message.toolCallId)) tokens += textTokens(visible.get(message.toolCallId));
    else tokens += Math.ceil(replayBytes([message]) / 4);
  }
  return tokens;
}
// Economics of the eligible set, or null when nothing is measured. Cold means a
// model switch or an idle cache, where the rebuild costs nothing.
export function cleanupEconomicsOf(
  ctx: any,
  s: State,
  rec: ReclaimableSummary,
  options: { cold: boolean; pressure: number | null },
): CleanupEconomics | null {
  if (rec.eligibleCount === 0 || rec.reclaimableTokens <= 0 || rec.tailTokens === null) return null;
  return assessCleanupEconomics({
    removedTokens: rec.reclaimableTokens,
    tailTokens: rec.tailTokens,
    cost: ctx?.model?.cost,
    cold: options.cold,
    requestsSoFar: countRecordedRequests(branchOf(ctx)),
    pressure: options.pressure,
    pressureThreshold: s.uiPrefs?.pressureThreshold ?? 60,
    appendOnly: s.editTiming === "cold-only" || s.ompAppendOnlyContext === true,
  });
}
function branchOf(ctx: any): readonly unknown[] | null {
  try {
    return ctx?.sessionManager?.getBranch?.() ?? null;
  } catch {
    return null;
  }
}

export type PulseAlert = { triggered: boolean; reason: "pressure" | "cold-cache" | "bloat" | null };
// Pressure and cold-cache alerts keep their rules. The stale-bloat alert is the
// cleanup economics itself: enough removable tokens, and a cleanup that pays now.
export function shouldAlertPulse(
  s: State,
  pressure: number | null,
  rec: ReclaimableSummary,
  coldCache = false,
  economics: CleanupEconomics | null = null,
  contextWindow: number | null = null,
): PulseAlert {
  const threshold = s.uiPrefs?.pressureThreshold ?? 60;
  if (rec.eligibleCount === 0 || rec.reclaimableChars < 2000) return { triggered: false, reason: null };
  if (threshold > 0 && pressure !== null && pressure >= threshold) return { triggered: true, reason: "pressure" };
  if (coldCache && rec.reclaimableChars >= 8000) return { triggered: true, reason: "cold-cache" };
  if (economics?.pays && economics.removedTokens >= adaptiveCleanupThreshold(contextWindow))
    return { triggered: true, reason: "bloat" };
  return { triggered: false, reason: null };
}
export type PulseContext = { tokens?: unknown; percent?: unknown; contextWindow?: unknown };
export type PulseObservation = {
  context: PulseContext | null | undefined;
  pressure: number | null;
  rec: ReclaimableSummary;
  economics: CleanupEconomics | null;
  alert: PulseAlert;
  actionable: boolean;
};
// One context read and one reclaimable scan for a whole delivery: the meter,
// the pulse footer and the adaptive-reminder claim all judge the same state,
// with the cold-cache flag as it stood when the delivery began.
export async function observePulse(
  ctx: any,
  s: State,
  opts?: { coldCache?: boolean; cacheCold?: boolean; edits?: Map<string, string> },
): Promise<PulseObservation> {
  let context: PulseContext | null | undefined;
  try {
    context = await ctx.getContextUsage();
  } catch {
    /* unavailable */
  }
  const tokens = finite(context?.tokens),
    window = finite(context?.contextWindow);
  const reportedPct = finite(context?.percent);
  const pressure =
    reportedPct !== null
      ? reportedPct
      : tokens !== null && window !== null && window > 0
        ? (tokens / window) * 100
        : null;
  const rec = reclaimableSummary(s, opts?.edits);
  const coldCache = !!opts?.coldCache;
  const economics = cleanupEconomicsOf(ctx, s, rec, { cold: coldCache || !!opts?.cacheCold, pressure });
  const alert = shouldAlertPulse(s, pressure, rec, coldCache, economics, window);
  return { context, pressure, rec, economics, alert, actionable: s.cues !== "off" && alert.triggered };
}
export async function footer(
  ctx: any,
  s: State,
  opts?: { coldCache?: boolean; cacheCold?: boolean; edits?: Map<string, string>; observation?: PulseObservation },
) {
  const observation =
    opts?.observation ??
    (await observePulse(ctx, s, { coldCache: opts?.coldCache, cacheCold: opts?.cacheCold, edits: opts?.edits }));
  const context = observation.context;
  const tokens = finite(context?.tokens),
    window = finite(context?.contextWindow);
  const ledger = resourceLedger(ctx);
  const recorded = "recordedUSD" in ledger ? ledger.recordedUSD?.total : null;
  const cache = "recordedCachedInputShare" in ledger ? ledger.recordedCachedInputShare : null;
  const cost = typeof recorded === "number" && recorded > 0 ? `$${recorded.toFixed(4)}` : "?";
  const share = typeof cache === "number" && Number.isFinite(cache) ? `${(100 * cache).toFixed(1)}%` : "?";
  const elapsed = Math.max(0, Math.floor((Date.now() - s.started) / 1000));
  // Meter style formats every Freehand resource line: the FreeHand style gives pulses the
  // same status line as the meter; Percent keeps the compact pulse line.
  const base =
    s.meterStyle === "freehand"
      ? `[FH pulse] ${freehandMeterLine(ctx, s, context, { turn: s.observedTurns }, "")}.`
      : `[FH pulse] ctx~${tokens ?? "?"}/${window ?? "?"} | recorded session cost~${cost} | cache~${share} | load elapsed=${elapsed}s | observed turns=${s.observedTurns}.`;
  const { pressure, rec, alert, economics } = observation;
  if (s.cues === "off") return base;
  if (!alert.triggered) return `${base} Estimates/partial ledger.`;
  const topList = rec.top.map((r) => `${r.id}(${r.tool}:${r.chars})`).join(", ");
  const review =
    s.contextAccess === "file"
      ? "Review the editable transcript and shorten or drop stale tool results there."
      : 'Review: freehand_context(action="inspect"). If results are stale, use action="drop" with exact ids[]; shorten useful evidence instead.';
  const reason =
    alert.reason === "cold-cache"
      ? " (cold cache after model switch)"
      : alert.reason === "pressure" && pressure !== null
        ? ` (pressure ${pressure.toFixed(1)}%)`
        : "";
  const economy = economics
    ? ` (≈${formatTokenCount(economics.removedTokens)} tokens; ${paybackPhrase(economics)})`
    : "";
  return `${base} Reclaimable≈${rec.reclaimableChars} chars across ${rec.eligibleCount} result(s)${reason}${economy}. ${review} Keep what you still need. Candidates: [${topList}].`;
}

// One neutral, model-facing resource line. Values only: no advice or candidates.
function fixed(value: number, digits: number): string {
  return value
    .toFixed(digits)
    .replace(/\.0+$/, "")
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");
}
function elapsedText(started: unknown): string {
  if (typeof started !== "number" || !Number.isFinite(started)) return "?";
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
  return `${Math.floor(seconds / 3_600)}h${Math.floor((seconds % 3_600) / 60)}m`;
}
type MeterContext = { sessionManager?: { getHeader?: () => { timestamp?: unknown } | null } };
// Prefer the native session header timestamp (persists across resume) over the
// plugin's in-memory load time; fall back to it only when the host omits one.
function sessionStarted(ctx: MeterContext | null | undefined, s: State): unknown {
  try {
    const raw = ctx?.sessionManager?.getHeader?.()?.timestamp;
    const parsed = typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" ? raw : Number.NaN;
    if (Number.isFinite(parsed)) return parsed;
  } catch {
    /* fall back to the in-memory start */
  }
  return s?.started;
}
// The latest provider request's input size: the newest assistant usage in the
// active branch. Missing, zero-filled, or partial usage is unknown, not zero.
function latestAssistantInput(ctx: any): number | null {
  try {
    const branch = ctx?.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return null;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry?.type !== "message" || entry?.message?.role !== "assistant") continue;
      const { quality, usage } = normalizeUsage(entry.message.usage);
      if (!usage || quality === "missing" || quality === "zero-or-unreported") return null;
      if (usage.input === null || usage.cacheRead === null || usage.cacheWrite === null) return null;
      return usage.input + usage.cacheRead + usage.cacheWrite;
    }
  } catch {
    /* unavailable */
  }
  return null;
}
// FreeHand's status_line, with the meter's existing known/unknown handling.
function freehandMeterLine(
  ctx: any,
  s: State,
  context: any,
  opts: { turn?: number; transcriptStatus?: string | null } | undefined,
  status: string,
): string {
  const tokens = latestAssistantInput(ctx) ?? finite(context?.tokens),
    window = finite(context?.contextWindow);
  const ledger = resourceLedger(ctx);
  const recorded = "recordedTokens" in ledger ? ledger.recordedTokens : null;
  let input = finite(recorded?.input),
    cacheRead = finite(recorded?.cacheRead),
    cacheWrite = finite(recorded?.cacheWrite),
    out = finite(recorded?.output);
  let cost = "recordedUSD" in ledger ? finite(ledger.recordedUSD?.total) : null;
  // Some providers report usage only on a run's final message, so mid-run totals
  // read as all zeros. Zero recorded tokens after a completed request is unknown, not zero.
  if ((input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + (out ?? 0) === 0) {
    input = cacheRead = cacheWrite = out = null;
    if (!cost) cost = null;
  }
  const totalIn = input !== null && cacheRead !== null && cacheWrite !== null ? input + cacheRead + cacheWrite : null;
  const observed = finite(s?.observedTurns);
  const turn = finite(opts?.turn) ?? observed;
  const started = sessionStarted(ctx, s);
  const elapsed =
    typeof started === "number" && Number.isFinite(started) ? Math.max(0, Date.now() - started) / 60_000 : null;
  const line = `[harness] turn ${turn === null ? "?" : Math.floor(turn)} | context ${tokens === null ? "?" : formatCount(tokens)}${window === null ? "" : ` / ${formatCount(window)}`} tokens | total in ${totalIn === null ? "?" : formatCount(totalIn)} (cached ${cacheRead === null ? "?" : formatCount(cacheRead)}) out ${out === null ? "?" : formatCount(out)}${cost === null ? "" : ` | ${formatDollars(cost)}`} | ${elapsed === null ? "?" : elapsed.toFixed(1)} min elapsed`;
  return status ? `${line} | ${status}` : line;
}
export async function meterLine(
  ctx: any,
  s: State,
  opts?: { turn?: number; transcriptStatus?: string | null; observation?: PulseObservation },
): Promise<string> {
  let context: PulseContext | null | undefined = opts?.observation?.context;
  if (!opts?.observation) {
    try {
      context = await ctx?.getContextUsage?.();
    } catch {
      /* unavailable */
    }
  }
  const status = typeof opts?.transcriptStatus === "string" ? opts.transcriptStatus.replace(/\s+/g, " ").trim() : "";
  if (s?.meterStyle === "freehand") return freehandMeterLine(ctx, s, context, opts, status);
  const tokens = finite(context?.tokens),
    window = finite(context?.contextWindow);
  const reported = finite(context?.percent);
  const pressure =
    reported !== null ? reported : tokens !== null && window !== null && window > 0 ? (tokens / window) * 100 : null;
  const ledger = resourceLedger(ctx);
  const recorded = "recordedUSD" in ledger ? finite(ledger.recordedUSD?.total) : null;
  const total = "recordedTokens" in ledger ? finite(ledger.recordedTokens?.total) : null;
  const cache = "recordedCachedInputShare" in ledger ? finite(ledger.recordedCachedInputShare) : null;
  const cost = recorded === null ? "?" : formatDollars(recorded);
  const cached = cache === null ? "?" : `${fixed(cache * 100, 1)}%`;
  const observed = finite(s?.observedTurns);
  const turn = finite(opts?.turn) ?? observed;
  const line = `[meter] turn ${turn === null ? "?" : Math.floor(turn)} | ctx ${formatTokenCount(tokens)}/${formatTokenCount(window)} (${pressure === null ? "?" : `${fixed(pressure, 1)}%`}) | tok ${formatTokenCount(total)} cached ${cached} | ${cost} | ${elapsedText(sessionStarted(ctx, s))}`;
  return status ? `${line} | ${status}` : line;
}

// ---- On-demand measured detail ----
// Explicit meter-details requests only. These helpers read existing ledgers when called
// and collect nothing in the background. meterLine(), footer() and prompts never use
// them, so the model-facing meter line, pulse cadence and prompt text are unchanged.
const REQUEST_SCOPE =
  "Newest assistant response on the active branch only; never summed, averaged or replaced by an older response. Unknown fields are null, never zero. uncached is the provider's non-cached input count; input = uncached + cacheRead + cacheWrite, only when all three are known. Auxiliary model_usage calls and cost are excluded.";
const PROJECTION_SCOPE =
  "UTF-8 bytes of visible text only: plain strings, text blocks, and summary or execution text. Excludes reasoning, tool-call arguments, signatures, images, IDs and provider wire framing. Not tokens.";
const OVERLAY_SCOPE =
  "One context edit, before and after. Projection is UTF-8 bytes of visible text, not tokens. The post-edit request is measured only after a later response is recorded; requestDelta covers everything added in between, so it is not an isolated edit effect.";
const DETAILS_SCOPE =
  "On-demand report. Recorded values are OMP's own measurements; the estimate is the host's context estimate and is kept separate. Never add the branch, nativeLedger, tree or overlay views together.";
const CHILD_SCOPE =
  "Linked task child journals only. A total is reported only when every linked call reported that field and no task call, journal or record was left out; otherwise it is null. knownSubtotal sums only reported values and is not a total.";
const CHILD_NOTES: Record<string, string> = {
  "none-recorded": "No task calls or unlinked journals recorded; there is no child usage to add.",
  unknown: "Task calls or journals exist but no child is linked; child usage is unknown, not zero.",
  partial: "Some task calls, journals or records could not be linked or read; their usage is unknown, not zero.",
  "linked-incomplete": "Linked child journals only; in-flight, unpersisted or evicted children may be absent.",
  unavailable: "Child usage is unknown, not zero.",
};

type Obj = Record<string, unknown>;
function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null;
}
function field(value: unknown, key: string): unknown {
  return isObj(value) ? value[key] : undefined;
}

// Visible text only. Strings, text blocks and model-visible summary or execution text count;
// reasoning, tool-call arguments, signatures, images, IDs and framing never do.
function visibleTexts(message: unknown): string[] {
  if (typeof message === "string") return [message];
  if (!isObj(message)) return [];
  const out: string[] = [];
  const content = message.content;
  if (typeof content === "string") out.push(content);
  else if (Array.isArray(content)) {
    for (const block of content)
      if (isObj(block) && block.type === "text" && typeof block.text === "string") out.push(block.text);
  }
  const role = message.role;
  if ((role === "branchSummary" || role === "compactionSummary") && typeof message.summary === "string")
    out.push(message.summary);
  if ((role === "bashExecution" || role === "pythonExecution") && message.excludeFromContext !== true) {
    const source = role === "bashExecution" ? message.command : message.code;
    if (typeof source === "string") out.push(source);
    if (typeof message.output === "string") out.push(message.output);
  }
  return out;
}
function visibleSegments(messages: readonly unknown[]): string[] {
  const out: string[] = [];
  if (!Array.isArray(messages)) return out;
  for (const message of messages) for (const text of visibleTexts(message)) out.push(text);
  return out;
}
function utf8Bytes(texts: readonly string[]): number {
  let bytes = 0;
  for (const text of texts) bytes += Buffer.byteLength(text, "utf8");
  return bytes;
}
export type ContextEditProjection = { unit: "utf8-bytes"; scope: string; before: number; after: number; delta: number };
// Undefined when the visible text sequence is unchanged. Otherwise UTF-8 byte counts only.
export function measureContextEdit(
  before: readonly unknown[],
  after: readonly unknown[],
): ContextEditProjection | undefined {
  const a = visibleSegments(before),
    b = visibleSegments(after);
  if (a.length === b.length && a.every((text, i) => text === b[i])) return undefined;
  const beforeBytes = utf8Bytes(a),
    afterBytes = utf8Bytes(b);
  return {
    unit: "utf8-bytes",
    scope: PROJECTION_SCOPE,
    before: beforeBytes,
    after: afterBytes,
    delta: afterBytes - beforeBytes,
  };
}

export type RecordedRequestQuality = "reported" | "partial" | "zero-or-unreported" | "missing";
export type RecordedRequest = {
  status: "recorded" | "none" | "unavailable";
  quality: RecordedRequestQuality | null;
  reason: string | null;
  entryId: string | null;
  at: number | null;
  provider: string | null;
  model: string | null;
  matchesCurrentModel: boolean | null;
  stopReason: string | null;
  usage: {
    uncached: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    input: number | null;
    output: number | null;
  };
  coverage: { uncached: boolean; cacheRead: boolean; cacheWrite: boolean; input: boolean; output: boolean };
  scope: string;
};
function noRequest(status: "none" | "unavailable", reason: string): RecordedRequest {
  return {
    status,
    quality: null,
    reason,
    entryId: null,
    at: null,
    provider: null,
    model: null,
    matchesCurrentModel: null,
    stopReason: null,
    usage: { uncached: null, cacheRead: null, cacheWrite: null, input: null, output: null },
    coverage: { uncached: false, cacheRead: false, cacheWrite: false, input: false, output: false },
    scope: REQUEST_SCOPE,
  };
}
function epochMs(value: unknown): number | null {
  const ms = typeof value === "string" ? Date.parse(value) : value;
  return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
}
function activeBranch(ctx: unknown): unknown[] | null {
  const sessionManager = field(ctx, "sessionManager");
  try {
    const getBranch = field(sessionManager, "getBranch");
    if (typeof getBranch !== "function") return null;
    const branch: unknown = getBranch.call(sessionManager);
    return Array.isArray(branch) ? branch : null;
  } catch {
    return null;
  }
}
function projectRequest(ctx: unknown, entry: Obj, message: Obj): RecordedRequest {
  const normalized = normalizeUsage(isObj(message.usage) ? message.usage : undefined);
  const u = normalized.usage;
  const uncached = u?.input ?? null,
    cacheRead = u?.cacheRead ?? null,
    cacheWrite = u?.cacheWrite ?? null,
    output = u?.output ?? null;
  // Token fields decide quality field by field; a missing cost never makes known tokens partial.
  const known = [uncached, cacheRead, cacheWrite, output].filter((v) => v !== null).length;
  const quality: RecordedRequestQuality =
    known === 4
      ? "reported"
      : known > 0
        ? "partial"
        : normalized.quality === "zero-or-unreported"
          ? "zero-or-unreported"
          : "missing";
  const input =
    uncached !== null && cacheRead !== null && cacheWrite !== null ? uncached + cacheRead + cacheWrite : null;
  const provider = typeof message.provider === "string" ? message.provider : null;
  const model = typeof message.model === "string" ? message.model : null;
  const current = modelKey(ctx);
  return {
    status: "recorded",
    quality,
    reason: null,
    entryId: typeof entry.id === "string" ? entry.id : null,
    at: epochMs(message.timestamp) ?? epochMs(entry.timestamp),
    provider,
    model,
    matchesCurrentModel:
      current !== null && provider !== null && model !== null ? current === `${provider}/${model}` : null,
    stopReason: typeof message.stopReason === "string" ? message.stopReason : null,
    usage: { uncached, cacheRead, cacheWrite, input, output },
    coverage: {
      uncached: uncached !== null,
      cacheRead: cacheRead !== null,
      cacheWrite: cacheWrite !== null,
      input: input !== null,
      output: output !== null,
    },
    scope: REQUEST_SCOPE,
  };
}
// Newest assistant response on the active branch. An unknown newest response stays unknown:
// an older response is never substituted. model_usage rows are auxiliary calls, not requests.
export function latestRecordedRequest(ctx: unknown): RecordedRequest {
  const branch = activeBranch(ctx);
  if (!branch) return noRequest("unavailable", "Active branch unavailable");
  try {
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      const message = isObj(entry) ? entry.message : undefined;
      if (isObj(entry) && entry.type === "message" && isObj(message) && message.role === "assistant")
        return projectRequest(ctx, entry, message);
    }
    return noRequest("none", "No assistant response on the active branch");
  } catch {
    return noRequest("unavailable", "Active branch read failed");
  }
}

function branchUsage(ctx: unknown) {
  const scope = "Own assistant responses on the active branch only.";
  const branch = activeBranch(ctx);
  if (!branch) return { status: "unavailable", reason: "Active branch unavailable", coverage: "unknown", scope };
  try {
    return usageFrom(branch);
  } catch {
    return { status: "unavailable", reason: "Branch usage read failed", coverage: "unknown", scope };
  }
}
// Read-only view of the treeResources fields this report uses.
type ChildView = { calls?: unknown; fieldCoverage?: Obj; recordedTokens?: Obj; reportedCostUSD?: unknown };
type TreeView = { status?: unknown; reason?: unknown; diagnostics?: Obj; linkedTaskChildren?: ChildView };
type ChildCoverage = { input: number; output: number; cacheRead: number; cacheWrite: number; reportedCostUSD: number };
function childUsageReport(tree: TreeView) {
  if (tree.status === "unavailable")
    return {
      status: "unavailable",
      reason: typeof tree.reason === "string" ? tree.reason : null,
      note: CHILD_NOTES.unavailable,
      scope: CHILD_SCOPE,
      linkedSessions: null,
      calls: null,
      unknownTaskCalls: null,
      unlinkedJournals: null,
      skippedFiles: null,
      invalidRecords: null,
      limitsReached: null,
      fieldCoverage: null,
      tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
      reportedCostUSD: null,
      knownSubtotal: null,
    };
  const d: Obj = tree.diagnostics ?? {};
  const children: ChildView = tree.linkedTaskChildren ?? {};
  const cover: Obj = children.fieldCoverage ?? {};
  const recorded: Obj = children.recordedTokens ?? {};
  const count = (v: unknown): number => finite(v) ?? 0;
  const taskCalls = count(d.taskCallIds),
    linked = count(d.linkedSessions),
    unmatched = count(d.unmatchedTaskCallIds);
  const unlinked = count(d.unlinkedJournals),
    skipped = count(d.skippedFiles),
    invalid = count(d.invalidRecords);
  const limits = d.limitsReached === true;
  // Anything that may hold child usage but was not linked, read or counted makes totals unknown.
  const incomplete = unmatched + unlinked + skipped + invalid + (limits ? 1 : 0);
  const calls = count(children.calls);
  const coverage: ChildCoverage = {
    input: count(cover.input),
    output: count(cover.output),
    cacheRead: count(cover.cacheRead),
    cacheWrite: count(cover.cacheWrite),
    reportedCostUSD: count(cover.reportedCostUSD),
  };
  const subtotal = {
    input: finite(recorded.input),
    output: finite(recorded.output),
    cacheRead: finite(recorded.cacheRead),
    cacheWrite: finite(recorded.cacheWrite),
    reportedCostUSD: finite(children.reportedCostUSD),
  };
  const exact = (k: keyof ChildCoverage) => calls > 0 && incomplete === 0 && coverage[k] === calls;
  const status =
    taskCalls === 0 && incomplete === 0
      ? "none-recorded"
      : linked === 0
        ? "unknown"
        : incomplete > 0
          ? "partial"
          : "linked-incomplete";
  return {
    status,
    note: CHILD_NOTES[status],
    scope: CHILD_SCOPE,
    linkedSessions: linked,
    calls,
    unknownTaskCalls: unmatched,
    unlinkedJournals: unlinked,
    skippedFiles: skipped,
    invalidRecords: invalid,
    limitsReached: limits,
    fieldCoverage: coverage,
    tokens: {
      input: exact("input") ? subtotal.input : null,
      output: exact("output") ? subtotal.output : null,
      cacheRead: exact("cacheRead") ? subtotal.cacheRead : null,
      cacheWrite: exact("cacheWrite") ? subtotal.cacheWrite : null,
    },
    reportedCostUSD: exact("reportedCostUSD") ? subtotal.reportedCostUSD : null,
    knownSubtotal: subtotal,
  };
}
type AfterState = "not-applicable" | "pending" | "received" | "unverified" | "unavailable";
function afterRequestState(before: RecordedRequest | null, after: RecordedRequest | null): AfterState {
  if (!after || after.status === "none") return "pending";
  if (after.status === "unavailable") return "unavailable";
  if (before?.status === "none") return "received";
  if (!before || before.entryId === null || after.entryId === null) return "unverified";
  return before.entryId === after.entryId ? "pending" : "received";
}
function requestDelta(before: RecordedRequest | null, after: RecordedRequest) {
  const change = (k: keyof RecordedRequest["usage"]): number | null => {
    const a = before?.usage[k] ?? null,
      b = after.usage[k];
    return a !== null && b !== null ? b - a : null;
  };
  return {
    uncached: change("uncached"),
    cacheRead: change("cacheRead"),
    cacheWrite: change("cacheWrite"),
    input: change("input"),
    output: change("output"),
  };
}
function overlayReport(measurement?: ContextEditMeasurement) {
  if (!measurement)
    return {
      status: "none",
      scope: OVERLAY_SCOPE,
      projection: null,
      beforeRequest: null,
      afterRequest: null,
      afterRequestStatus: "not-applicable",
      requestDelta: null,
    };
  const beforeRequest = measurement.beforeRequest ?? null,
    afterRequest = measurement.afterRequest ?? null;
  if (!measurement.projection)
    return {
      status: "no-visible-text-change",
      scope: OVERLAY_SCOPE,
      projection: null,
      beforeRequest,
      afterRequest,
      afterRequestStatus: "not-applicable",
      requestDelta: null,
    };
  const afterRequestStatus = afterRequestState(beforeRequest, afterRequest);
  return {
    status: "measured",
    scope: OVERLAY_SCOPE,
    projection: measurement.projection,
    beforeRequest,
    afterRequest,
    afterRequestStatus,
    requestDelta: afterRequestStatus === "received" && afterRequest ? requestDelta(beforeRequest, afterRequest) : null,
  };
}

// The measured post-edit request stays apart from the host estimate. Pass beforeRequest
// captured before the edit; afterRequest only once a later response has been recorded.
export type ContextEditMeasurement = {
  projection: ContextEditProjection | undefined;
  beforeRequest: RecordedRequest;
  afterRequest?: RecordedRequest;
};
export type MeterDetailsOptions = { signal?: AbortSignal; childOffset?: number };
// Explicit details command only: treeResources walks linked journals, so never call this per request.
export async function meterDetails(
  ctx: unknown,
  measurement?: ContextEditMeasurement,
  options: MeterDetailsOptions = {},
) {
  let context: unknown = undefined;
  try {
    const getUsage = field(ctx, "getContextUsage");
    if (typeof getUsage === "function") context = await getUsage.call(ctx);
  } catch {
    /* unavailable */
  }
  const offset =
    typeof options.childOffset === "number" && Number.isFinite(options.childOffset)
      ? Math.max(0, Math.floor(options.childOffset))
      : 0;
  const tree = treeResources(ctx, options.signal, offset);
  return {
    scope: DETAILS_SCOPE,
    estimate: {
      source: "Host context estimate from getContextUsage(); not provider-measured.",
      tokens: finite(field(context, "tokens")),
      contextWindow: finite(field(context, "contextWindow")),
      percent: finite(field(context, "percent")),
    },
    latestRequest: latestRecordedRequest(ctx),
    branch: branchUsage(ctx),
    nativeLedger: resourceLedger(ctx),
    tree,
    childUsage: childUsageReport(tree),
    overlay: overlayReport(measurement),
  };
}
