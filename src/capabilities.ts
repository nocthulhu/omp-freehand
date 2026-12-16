import { effortChoices, finite } from "./common.ts";

// One compact entry point; exact action names and authorization unchanged.
const HELP_TOPICS: Record<string, Record<string, string>> = {
  context: {
    inspect:
      'List active result IDs as JSON: results[] rows carry id, optional shortId, tool, chars, optional mediaBytes, preview, plus reclaimable. pageSize caps rows (1–50; default 25, 15 with level="compact"); use nextOffset as offset for the next page. stdout is JSON even when display compacts it, so CLI filters use jq on .results[], not awk. Example: freehand_context inspect --level compact.',
    groups:
      "Group active editable results by user turn or tool-call batch; query=turn|batch, optional id selects exact group; offset pages.",
    history:
      "Search recorded user/assistant/tool text on current branch (literal query, offset). For other sessions use native history:// where permitted.",
    archive: "Find inactive recorded text results (optional literal query, offset).",
    cache: "Inspect cache position of id or ids; historical cache share, not a prediction.",
    output: "Find native spill references for exact result id; use native read for raw data.",
    recall:
      "Read recorded original for id (full ID or unambiguous shortId prefix >=6 chars); query searches literal matching lines, offset pages. Example: freehand_context recall --id <id|shortId>.",
    shorten:
      'Replace active text result with shorter summary; id and summary required; id accepts a full ID or unambiguous shortId prefix (>=6 chars). Example: freehand_context shorten --id <id|shortId> --summary "<faithful summary>".',
    drop: "Hide old active text results by single id or batch ids (1–100 IDs); accepts full IDs or unambiguous shortId prefixes (>=6 chars). A batch applies every applicable id in one reversible entry and reports skipped ids by reason (already edited, not eligible, too small, would not reduce); it fails only when none apply. Original retained. Example: freehand_context drop --ids <shortId1> <shortId2>.",
    restore: "Clear saved overlay for id or 1–100 ids; accepts full IDs or unambiguous shortId prefixes (>=6 chars).",
    reset: "Clear all saved overlays on current branch.",
  },
  resources: {
    pulse:
      "Compact host context, recorded session cost/cache, elapsed time and reclaimable hotspot hints when pressure, cold-cache model switch, or a stale-output cleanup that pays back trips; unknown is not zero.",
    meter:
      "Detailed usage, native ledger and separate linked journal tree; offset pages child records. Never add these views.",
    breakdown: "Native host context categories.",
    effort: "Inspect effort grant; optional level changes only within user-authorized model ceiling.",
    models: "Authenticated model catalog; query, offset, or query=@role.",
  },
  capabilities: {
    tools: "Inspect user-granted tools; id or ids activates only exact authorized native names.",
    prompt: "Show prompt preparation report.",
    help: "List topics or query a topic/action for details.",
  },
  batch: {
    transcript_export:
      "Export 1–25 eligible result IDs via id or ids (full IDs or unambiguous shortId prefixes >=6 chars), max 1 MiB; edit only results[].text (null=drop); keep file private.",
    transcript_apply: "Validate and atomically commit prepared transcript edits; originals preserved.",
    transcript_discard: "Discard temporary export without applying.",
  },
  experimental: {
    assistant_inspect:
      "Only when user explicitly enabled experimental assistant overlays: list eligible unsigned historical text. Exact ID for shorten/recall/restore; no drop/export. Native replay may reject edits. Prefer native Shake when available.",
  },
};
export function operationHelp(queryRaw: unknown) {
  const q = typeof queryRaw === "string" ? queryRaw.trim().toLowerCase() : "";
  const topics = Object.fromEntries(Object.entries(HELP_TOPICS).map(([k, v]) => [k, Object.keys(v)]));
  if (!q)
    return {
      topics,
      note: 'Optional operations; query a topic or action for details. Positive triggers: reclaimable hotspots, cold-cache model switch, or recall of recorded originals. Context hygiene is the model\'s job: clean stale output in one batch when a reminder or alerted pulse appears. Editing may disturb cache. Native history and permissions remain unchanged. inspect returns JSON (results[] with id, optional shortId, tool, chars, optional mediaBytes, preview, plus reclaimable) even when display compacts it; CLI filters use jq on .results[], not awk. pageSize caps rows (1–50; default 25, 15 with level="compact"); use nextOffset as offset for the next page. drop/shorten/recall/restore/transcript_export accept full IDs or unambiguous shortId prefixes (>=6 chars). CLI examples: freehand_context inspect --level compact; freehand_context drop --ids <shortId1> <shortId2>.',
    };
  if (Object.prototype.hasOwnProperty.call(HELP_TOPICS, q)) return { topic: q, actions: HELP_TOPICS[q] };
  for (const [topic, actions] of Object.entries(HELP_TOPICS))
    if (Object.prototype.hasOwnProperty.call(actions, q)) return { topic, action: q, usage: actions[q] };
  return { status: "unknown-topic", topics };
}

// Discover the existing native usage command rather than spawning a second
// quota poller. No command, network access or credential lookup occurs here.
const quotaDiscovery = {
  command: "omp usage --json --redact",
  providerExample: "omp usage --json --redact --provider anthropic",
  note: "Optional when quota affects a task. Use native usage reports only if permitted; inspect relevant provider windows and reset times, not account identifiers. Missing quota is unknown, not unlimited. Avoid repeated polling, raw credential access and reset/redeem operations. Native routing, user budgets and permissions still apply.",
};
// Read-only host catalog. Never serialize a raw model, registry, account or credential.
export function modelDiscovery(ctx: any, queryRaw: unknown, offsetRaw: unknown) {
  const api = ctx.models;
  if (!api || typeof api.list !== "function" || typeof api.current !== "function")
    return { status: "unavailable", reason: "Host model query facade unavailable" };
  const query = typeof queryRaw === "string" ? queryRaw.trim().slice(0, 200) : "";
  const offset = typeof offsetRaw === "number" && Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
  const boundedString = (v: unknown) => (typeof v === "string" ? v.slice(0, 300) : null);
  const key = (m: any) =>
    typeof m?.provider === "string" && typeof m?.id === "string" ? `${m.provider}/${m.id}` : null;
  const current = api.current();
  const currentKey = key(current);
  const family = (m: any) => {
    try {
      return m && typeof api.family === "function" ? api.family(m) : null;
    } catch {
      return null;
    }
  };
  const currentFamily = family(current);
  const summarize = (m: any) => {
    if (!key(m)) return null;
    const f = family(m);
    return {
      model: boundedString(key(m)),
      name: boundedString(m.name),
      kind: boundedString(m.kind ?? "chat"),
      sameFamilyAsCurrent: typeof f === "string" && typeof currentFamily === "string" ? f === currentFamily : null,
      contextWindow: finite(m.contextWindow),
      maxOutputTokens: finite(m.maxTokens),
      efforts: effortChoices({ model: m }),
      inputModalities: Array.isArray(m.input)
        ? [...new Set(m.input.filter((v: unknown) => v === "text" || v === "image" || v === "audio" || v === "video"))]
        : null,
      catalogPriceUSDPerMillion: {
        input: finite(m.cost?.input),
        output: finite(m.cost?.output),
        cacheRead: finite(m.cost?.cacheRead),
        cacheWrite: finite(m.cost?.cacheWrite),
      },
    };
  };
  const models = api.list();
  if (!Array.isArray(models)) return { status: "unavailable", reason: "Host catalog not available" };
  const all = new Map<string, any>();
  for (const m of models) {
    const k = key(m);
    if (k && (m.kind === undefined || m.kind === "chat") && !all.has(k)) all.set(k, m);
  }
  // Only explicit role aliases are resolved; no speculative automatic model selection.
  let resolved = null;
  if (query.startsWith("@") && typeof api.resolve === "function") {
    const candidate = api.resolve(query);
    const k = key(candidate);
    if (k && all.has(k)) resolved = summarize(all.get(k));
    return {
      status: resolved ? "resolved" : "not-found",
      query,
      current: summarize(current),
      resolved,
      quotaDiscovery,
      note: "Base model only; native task role, allowlist, effort and routing rules still apply. Catalog prices are not billing or quota data.",
    };
  }
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = [...all.values()]
    .filter((m) =>
      words.every((w) => `${key(m)} ${typeof m.name === "string" ? m.name : ""}`.toLowerCase().includes(w)),
    )
    .sort((a, b) => Number(key(b) === currentKey) - Number(key(a) === currentKey) || key(a)!.localeCompare(key(b)!));
  const size = 8;
  return {
    status: "available",
    query,
    current: summarize(current),
    total: matches.length,
    offset,
    nextOffset: offset + size < matches.length ? offset + size : null,
    results: matches.slice(offset, offset + size).map(summarize),
    quotaDiscovery,
    note: "Read-only authenticated chat-model catalog, not a capability ranking or quota check. Native task allowlists, role restrictions, provider availability and user budgets still apply. Catalog prices may differ from actual billing.",
  };
}
