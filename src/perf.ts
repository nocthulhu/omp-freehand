// Exact single-entry cache: no stale-by-object-identity assumptions.
import { createHash } from "node:crypto";

export type PromptCacheKey = { baseHash: string; promptMode: string };
export type PromptCache<T = unknown> = {
  key: PromptCacheKey;
  value: T;
};
export type PromptCacheHost = {
  perf?: {
    promptHits: number;
    promptMisses: number;
    promptBypasses: number;
    contextScans: number;
    contextMessages: number;
    branchEntries: number;
  };
  uiPrefs?: { promptCache?: boolean };
  promptMode?: string;
  promptCache?: PromptCache;
};
type PromptComputation = {
  prepared?: { blocks: string[] };
  tactics?: { blocks: string[] };
};
export function promptCacheKey(base: readonly string[], promptMode: string): PromptCacheKey {
  const hash = createHash("sha256");
  for (const b of base) {
    hash.update(`${Buffer.byteLength(b, "utf8")}:`);
    hash.update(b, "utf8");
    hash.update(";");
  }
  return { baseHash: hash.digest("hex"), promptMode };
}
export function promptCacheMatches(a: PromptCacheKey, b: PromptCacheKey) {
  return a.promptMode === b.promptMode && a.baseHash === b.baseHash;
}
function snapshot<T extends PromptComputation>(computed: T): T {
  // Transformations may alias the host input; snapshot their block arrays.
  const out: PromptComputation = { ...computed };
  if (computed.prepared) out.prepared = { ...computed.prepared, blocks: computed.prepared.blocks.slice() };
  if (computed.tactics) out.tactics = { ...computed.tactics, blocks: computed.tactics.blocks.slice() };
  return out as T;
}
export function cachedPrompt<T extends PromptComputation>(
  s: PromptCacheHost,
  base: readonly string[],
  compute: () => T,
): T {
  const stats = (s.perf ??= {
    promptHits: 0,
    promptMisses: 0,
    promptBypasses: 0,
    contextScans: 0,
    contextMessages: 0,
    branchEntries: 0,
  });
  const key = s.uiPrefs?.promptCache === false ? null : promptCacheKey(base, s.promptMode ?? "");
  if (key && s.promptCache && promptCacheMatches(key, s.promptCache.key)) {
    stats.promptHits++;
    return s.promptCache.value as T;
  }
  if (key) stats.promptMisses++;
  else stats.promptBypasses++;
  const computed = compute();
  const value = key ? snapshot(computed) : computed;
  s.promptCache = key ? { key, value } : undefined;
  return value;
}
