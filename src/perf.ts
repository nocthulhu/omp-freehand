// Exact bounded single-entry cache: no stale-by-object-identity assumptions.
export type PromptCache = {
  key: { base: string[]; skills: string[] | null; mode: string; skillMode: string; toolVisible: boolean };
  value: any;
};
export function promptCacheKey(
  base: string[],
  skills: unknown,
  mode: string,
  skillMode: string,
  toolVisible = true,
): PromptCache["key"] | null {
  let chars = 0;
  if (base.length > 128) return null;
  for (const b of base) {
    if (typeof b !== "string" || (chars += b.length) > 524288) return null;
  }
  let rows: string[] | null = null;
  if (skillMode === "catalog" && Array.isArray(skills)) {
    if (skills.length > 2048) return null;
    rows = [];
    // Invalid registry rows are ignored by prepareCatalog; ordered valid pairs
    // preserve duplicate and ambiguity semantics. Never retain whole skill objects.
    let total = 0;
    for (const s of skills) {
      if (!s || typeof s.name !== "string" || typeof s.description !== "string" || !/^[A-Za-z0-9_.-]+$/.test(s.name))
        continue;
      if ((total += s.name.length + s.description.length) > 262144) return null;
      rows.push(s.name, s.description);
    }
  }
  return { base: base.slice(), skills: rows, mode, skillMode, toolVisible };
}
const same = (a: string[] | null, b: string[] | null) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]));
export function samePromptKey(a: PromptCache["key"], b: PromptCache["key"]) {
  return (
    a.mode === b.mode &&
    a.toolVisible === b.toolVisible &&
    a.skillMode === b.skillMode &&
    same(a.base, b.base) &&
    same(a.skills, b.skills)
  );
}
export function prepareCached(s: any, base: string[], skills: unknown, compute: () => any) {
  const stats = (s.perf ??= {
    promptHits: 0,
    promptMisses: 0,
    promptBypasses: 0,
    contextScans: 0,
    contextMessages: 0,
    branchEntries: 0,
  });
  const key =
    s.uiPrefs?.promptCache === false
      ? null
      : promptCacheKey(base, skills, s.promptMode, s.skillMode, s.contextAccess !== "file");
  if (key && s.promptCache && samePromptKey(key, s.promptCache.key)) {
    stats.promptHits++;
    return s.promptCache.value;
  }
  if (key) stats.promptMisses++;
  else stats.promptBypasses++;
  const computed = compute();
  // Snapshot arrays returned by transformations (which may alias the host input).
  const value = key
    ? {
        ...computed,
        prepared: { ...computed.prepared, blocks: computed.prepared.blocks.slice() },
        tactics: { ...computed.tactics, blocks: computed.tactics.blocks.slice() },
      }
    : computed;
  s.promptCache = key ? { key, value } : undefined;
  return value;
}
