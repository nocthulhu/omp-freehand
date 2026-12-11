// Cache economics for context cleanup. Pure: no host, IO or inference calls.
// Callers supply token counts, catalog prices and already-known warm/cold and
// request-count facts.
//
// Model. Removing R stale tokens from a warm prompt cache breaks the reusable
// prefix at the earliest edited item, so the T tokens that remain after it are
// re-written (cacheWrite) once instead of re-read (cacheRead):
//   first request after the cleanup: T*(cw-cr) - R*cr extra cost;
//   every later request:             saves R*cr, the stale tokens no longer re-read.
// Catalog prices are $ per million tokens, so with rebuildOnce = T*(cw-cr) and
// carryPerRequest = R*cr (both divided by 1e6), breakEvenRequests is their ratio.
// A cold cache has no warm prefix to break: the suffix is written either way,
// so the rebuild is free and the cleanup saves R*cw at once.
//
// Horizon. Copernican median: the remaining requests are about as many as the
// requests already made, but never fewer than ten.

export type CachePriceSource = "model" | "default";
export type CachePrices = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  source: CachePriceSource;
  // cacheRead / input: what a cached token costs relative to a fresh one.
  ratio: number;
};
export type CostLike = { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown } | null | undefined;

export const CACHE_WARM_MS = 5 * 60 * 1000;
export const CACHE_TAIL_TOKENS = 8192;
// Smallest stale-token count that is worth an interruption, before the window share applies.
export const CLEANUP_MIN_TOKENS = 8000;
const MIN_HORIZON_REQUESTS = 10;
// Relative units for an unpriced model: Anthropic's 5-minute cache, conservative.
const DEFAULT_CACHE_PRICES = { input: 1, cacheRead: 0.1, cacheWrite: 1.25 };

const positiveOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
const nonNegativeOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/**
 * Catalog prices. Missing cacheRead falls back to 10% of input; missing or
 * zero cacheWrite falls back to input (automatic caching with no write premium).
 * Without a usable input price the relative defaults apply and any amount
 * derived from them is unitless, never a dollar figure.
 */
export function cachePrices(cost?: CostLike): CachePrices {
  const input = positiveOrNull(cost?.input);
  if (input === null) {
    const { input: base, cacheRead, cacheWrite } = DEFAULT_CACHE_PRICES;
    return { input: base, cacheRead, cacheWrite, source: "default", ratio: cacheRead / base };
  }
  const cacheRead = nonNegativeOrNull(cost?.cacheRead) ?? input * 0.1;
  const cacheWrite = positiveOrNull(cost?.cacheWrite) ?? input;
  return { input, cacheRead, cacheWrite, source: "model", ratio: cacheRead / input };
}

/** Cold unless the same model made a request within the last five minutes. */
export function cacheIsCold(state: {
  model: string | null | undefined;
  lastModel: string | null | undefined;
  lastRequestAt: number | null | undefined;
  now: number;
}): boolean {
  if (!state.model || !state.lastModel || state.lastModel !== state.model) return true;
  if (typeof state.lastRequestAt !== "number" || !Number.isFinite(state.lastRequestAt)) return true;
  return !(state.now - state.lastRequestAt <= CACHE_WARM_MS);
}

/** Token estimate shared by the whole plugin: ceil(UTF-8 bytes / 4). */
export function textTokens(text: string | null | undefined): number {
  return typeof text === "string" && text.length ? Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4)) : 0;
}

/** Copernican horizon: about as many requests remain as have been made, and at least ten. */
export function expectedRemainingRequests(requestsSoFar?: number | null): number {
  const requests = nonNegativeOrNull(requestsSoFar);
  return Math.max(MIN_HORIZON_REQUESTS, requests === null ? 0 : Math.floor(requests));
}

export type CleanupEconomicsReason = "cold-cache" | "pressure" | "pays-back" | "tail-small" | "not-yet";
export type CleanupEconomics = {
  /** R: tokens the cleanup removes. */
  removedTokens: number;
  /** T: tokens still after the earliest edited item, excluding the removed ones. */
  tailTokens: number;
  /** Saved per later request (catalog $, or relative units when priceSource is "default"). */
  carryPerRequest: number;
  /** Paid once to rewrite the tail; 0 when the cache is cold. */
  rebuildOnce: number;
  /** rebuildOnce / carryPerRequest. 0 when nothing is rebuilt; Infinity when savings never repay it. */
  breakEvenRequests: number;
  requestsSoFar: number | null;
  expectedRemainingRequests: number;
  cold: boolean;
  pressure: number | null;
  pressureThreshold: number | null;
  pays: boolean;
  reason: CleanupEconomicsReason;
  priceSource: CachePriceSource;
  prices: CachePrices;
};
export type CleanupEconomicsInput = {
  removedTokens?: number | null;
  tailTokens?: number | null;
  /** Pre-resolved prices; when absent they come from `cost`. */
  prices?: CachePrices;
  cost?: CostLike;
  cold?: boolean;
  requestsSoFar?: number | null;
  /** Percent of the context window in use. */
  pressure?: number | null;
  /** Percent threshold; zero or absent disables the pressure rule. */
  pressureThreshold?: number | null;
};

/**
 * Judge one cleanup. The reason follows the first rule that holds, in this
 * order: cold cache, pressure (cleanup also postpones compaction), payback
 * within the horizon, and a tail small enough to rewrite cheaply.
 */
export function assessCleanupEconomics(input: CleanupEconomicsInput): CleanupEconomics {
  const prices = input.prices ?? cachePrices(input.cost);
  const removedTokens = Math.floor(nonNegativeOrNull(input.removedTokens) ?? 0);
  const tailTokens = Math.floor(nonNegativeOrNull(input.tailTokens) ?? 0);
  const cold = input.cold === true;
  const carryPerRequest = (removedTokens * prices.cacheRead) / 1_000_000;
  const rebuildOnce = cold ? 0 : Math.max(0, (tailTokens * (prices.cacheWrite - prices.cacheRead)) / 1_000_000);
  let breakEvenRequests: number;
  if (rebuildOnce <= 0) breakEvenRequests = 0;
  else if (carryPerRequest <= 0) breakEvenRequests = Infinity;
  else breakEvenRequests = rebuildOnce / carryPerRequest;
  const requests = nonNegativeOrNull(input.requestsSoFar);
  const expected = expectedRemainingRequests(requests);
  const pressure = nonNegativeOrNull(input.pressure);
  const pressureThreshold = positiveOrNull(input.pressureThreshold);
  const underPressure = pressure !== null && pressureThreshold !== null && pressure >= pressureThreshold;
  const paysBack = breakEvenRequests <= expected;
  const smallTail = tailTokens <= CACHE_TAIL_TOKENS;
  const pays = cold || smallTail || underPressure || paysBack;
  const reason: CleanupEconomicsReason = cold
    ? "cold-cache"
    : underPressure
      ? "pressure"
      : paysBack
        ? "pays-back"
        : smallTail
          ? "tail-small"
          : "not-yet";
  return {
    removedTokens,
    tailTokens,
    carryPerRequest,
    rebuildOnce,
    breakEvenRequests,
    requestsSoFar: requests === null ? null : Math.floor(requests),
    expectedRemainingRequests: expected,
    cold,
    pressure,
    pressureThreshold,
    pays,
    reason,
    priceSource: prices.source,
    prices,
  };
}

/** Stale tokens needed before an adaptive reminder or alert: 8k, or 2% of the window when that is larger. */
export function adaptiveCleanupThreshold(contextWindow?: number | null): number {
  const window = positiveOrNull(contextWindow);
  return Math.max(CLEANUP_MIN_TOKENS, window === null ? 0 : Math.floor(window * 0.02));
}

/** log2 size class: the key changes when the removable amount doubles. */
export function cleanupSizeBucket(tokens: number): number {
  return Math.floor(Math.log2(Math.max(1, tokens)));
}

/**
 * Stable key for an adaptive context alert. It changes only when the economic
 * reason changes (cache turns cold, pressure crosses, payback starts or stops)
 * or the removable amount doubles. Null when the cleanup is too small or does not pay.
 */
export function adaptiveCleanupAlertKey(economics: CleanupEconomics | null | undefined, contextWindow?: number | null): string | null {
  if (!economics || !economics.pays || economics.removedTokens < adaptiveCleanupThreshold(contextWindow)) return null;
  return `${economics.reason}:${cleanupSizeBucket(economics.removedTokens)}`;
}

/** Provider requests already made: assistant messages that carry a usage object. Null when the branch is unknown. */
export function countRecordedRequests(branch: readonly unknown[] | null | undefined): number | null {
  if (!Array.isArray(branch)) return null;
  let count = 0;
  for (const entry of branch) {
    const record = entry as { type?: unknown; message?: { role?: unknown; usage?: unknown } } | null | undefined;
    if (record?.type === "message" && record.message?.role === "assistant" && typeof record.message.usage === "object" && record.message.usage !== null) count++;
  }
  return count;
}

/** Compact token count: 950, 259k, 1.3M. */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value)) return "?";
  const abs = Math.abs(value);
  if (abs < 999.5) return String(Math.round(value));
  if (abs < 999_500) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Dollar amount: $1.89, $0.0042, $0. */
export function formatMoney(value: number): string {
  if (!Number.isFinite(value)) return "?";
  if (value === 0) return "$0";
  if (Math.abs(value) < 0.0001) return "<$0.0001";
  return `$${value.toFixed(Math.abs(value) < 0.01 ? 4 : 2)}`;
}

/** Whole count with thousands separators: 1,300. */
export function formatCount(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : "?";
}

/** How soon the rebuild is repaid, as a short clause. */
export function paybackPhrase(economics: CleanupEconomics): string {
  const breakEven = economics.breakEvenRequests;
  if (breakEven <= 0) return "pays at once";
  if (!Number.isFinite(breakEven)) return "per-request savings never repay the cache rebuild at these prices";
  const requests = Math.ceil(breakEven);
  return `pays back after ≈${formatCount(requests)} ${requests === 1 ? "request" : "requests"}`;
}
