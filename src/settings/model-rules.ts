// Presets by model pattern or @role selector.
import { knownPreset, presetNames } from "./presets.ts";
import type { CustomPresetMap } from "./custom-presets.ts";
export type ModelRule = { pattern: string; preset: string };
export function parseModelRules(text: unknown, custom?: CustomPresetMap): ModelRule[] | { error: string } {
  if (typeof text !== "string") return { error: "Use comma-separated pattern=preset rules." };
  const rules: ModelRule[] = [];
  for (const token of text
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)) {
    const [pattern, preset, ...rest] = token.split("=").map((part) => part.trim());
    if (rest.length || preset === undefined || !pattern)
      return { error: `Invalid model rule "${token}"; use pattern=preset.` };
    if (pattern.startsWith("@") ? !/^@[a-z0-9_-]+$/.test(pattern) : !/^[a-z0-9._:@/*+-]+$/.test(pattern))
      return { error: `Invalid model pattern "${pattern}"; use a model glob or @role selector.` };
    if (!knownPreset(preset, custom))
      return { error: `Unknown preset "${preset}" for ${pattern}; use one of ${presetNames(custom).join(", ")}.` };
    rules.push({ pattern, preset });
  }
  return rules;
}
function safeGlobMatch(pattern: string, text: string): boolean {
  if (pattern.length > 512 || text.length > 8192) return false;
  let p = 0,
    t = 0,
    lastStar = -1,
    retryAt = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === text[t]) {
      p++;
      t++;
      continue;
    }
    if (p < pattern.length && pattern[p] === "*") {
      lastStar = p++;
      retryAt = t;
      continue;
    }
    if (lastStar >= 0) {
      p = lastStar + 1;
      t = ++retryAt;
      continue;
    }
    return false;
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}
export function normalizeRole(value: string): string {
  return value.trim().toLowerCase().replace(/^@/, "");
}
export function modelPatternMatches(pattern: string, model: string): boolean {
  const key = model.toLowerCase();
  const slash = key.indexOf("/");
  const id = key.slice(slash + 1);
  return safeGlobMatch(pattern, key) || safeGlobMatch(pattern, id);
}
// A pattern matches the whole provider/model key or the model id alone.
export function matchModelRule(
  rules: readonly ModelRule[],
  model: string | null | undefined,
  roles?: readonly string[],
): ModelRule | undefined {
  const roleSet = roles
    ? new Set(roles.filter((role): role is string => typeof role === "string").map(normalizeRole))
    : undefined;
  for (const rule of rules) {
    if (rule.pattern.startsWith("@")) {
      if (roleSet?.has(normalizeRole(rule.pattern))) return rule;
      continue;
    }
    if (model && modelPatternMatches(rule.pattern, model)) return rule;
  }
  return undefined;
}
