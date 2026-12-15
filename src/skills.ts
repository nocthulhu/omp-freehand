import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { Stats } from "node:fs";

export type SkillScope = "project" | "foreign-project" | "global";
export type CatalogSkillRow = { name: string; description: string; scope?: SkillScope; family?: string };
export type HostSkillMeta = {
  name: string;
  description: string;
  filePath?: string;
  baseDir?: string;
  source?: string;
  provider?: string;
  level?: string;
};
export type SkillFamilySummary = {
  family: string;
  count: number;
  partial: boolean;
  scope: "foreign-project" | "grouped";
};
export type CompactSkillPlan = {
  rows: CatalogSkillRow[];
  visible: Set<string>;
  foldedCount: number;
  families: SkillFamilySummary[];
};

export const COMPACT_MIN_TOTAL = 12;
export const COMPACT_MIN_FAMILY = 3;

const MAX_SKILL_HEAD_BYTES = 65536;
const PROVENANCE_CACHE_MAX = 512;
const PROVENANCE_READ_BYTES = 16384;

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const BARE_DRIVE_RE = /^[A-Za-z]:\/?$/;

function resolveSegments(parts: string[], absolute: boolean): string[] {
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
      continue;
    }
    out.push(part);
  }
  return out;
}

export function normalizeProjectPath(p: string): string {
  if (typeof p !== "string" || p === "") return "";
  const isWindowsStyle = WINDOWS_DRIVE_RE.test(p);
  const slash = p.replace(/\\/g, "/");
  let result: string;
  if (isWindowsStyle) {
    const drive = slash.slice(0, 2);
    const rest = slash.slice(2).replace(/\/{2,}/g, "/");
    const segments = resolveSegments(rest.split("/"), true);
    result = segments.length > 0 ? `${drive}/${segments.join("/")}` : `${drive}/`;
    return result.toLowerCase();
  }
  const collapsed = slash.replace(/\/{2,}/g, "/");
  const absolute = collapsed.startsWith("/");
  const segments = resolveSegments(collapsed.split("/"), absolute);
  if (absolute) result = segments.length > 0 ? `/${segments.join("/")}` : "/";
  else result = segments.length > 0 ? segments.join("/") : ".";
  return process.platform === "win32" ? result.toLowerCase() : result;
}

export function pathMatchesProject(cwd: string, projectPath: string): boolean {
  if (typeof cwd !== "string" || typeof projectPath !== "string") return false;
  const current = normalizeProjectPath(cwd);
  const project = normalizeProjectPath(projectPath);
  if (!current || !project || project === "/" || BARE_DRIVE_RE.test(project)) return false;
  return current === project || current.startsWith(`${project}/`);
}

function unquoteYamlScalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    let end = -1;
    for (let i = 1; i < value.length; i++) {
      if (value[i] === "\\") i++;
      else if (value[i] === '"') {
        end = i;
        break;
      }
    }
    if (end > 0) {
      const inner = value.slice(1, end);
      try {
        return JSON.parse(`"${inner}"`) as string;
      } catch {
        return inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      }
    }
    return value.slice(1).trim();
  }
  if (value.startsWith("'")) {
    let out = "";
    for (let i = 1; i < value.length; i++) {
      if (value[i] === "'") {
        if (value[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        return out;
      }
      out += value[i];
    }
    return out;
  }
  const comment = value.search(/\s+#/);
  return (comment >= 0 ? value.slice(0, comment) : value).trim();
}

function splitInlineArray(inner: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] as string;
    if (quote === '"') {
      current += ch;
      if (ch === "\\" && i + 1 < inner.length) current += inner[++i];
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") current += inner[++i];
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => unquoteYamlScalar(part)).filter((part) => part !== "");
}

function parseInlineProjects(value: string): string[] {
  const start = value.indexOf("[");
  const end = value.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  return splitInlineArray(value.slice(start + 1, end));
}

export function parseProvenanceProjects(frontmatter: string): string[] {
  if (typeof frontmatter !== "string" || frontmatter === "") return [];
  const text = frontmatter.replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  let start = 0;
  let end = lines.length;
  const first = (lines[0] ?? "").replace(/\s+$/, "");
  if (first === "---") {
    start = 1;
    end = -1;
    for (let i = 1; i < lines.length; i++) {
      const trimmed = (lines[i] ?? "").trim();
      if (trimmed === "---" || trimmed === "...") {
        end = i;
        break;
      }
    }
    if (end < 0) return [];
  }

  let inProvenance = false;
  for (let i = start; i < end; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    if (!inProvenance) {
      if (indent === 0 && /^x-omp-provenance\s*:/.test(line)) inProvenance = true;
      continue;
    }
    if (indent === 0) break;
    const projectsMatch = line.match(/^(\s+)projects\s*:\s*(.*)$/);
    if (!projectsMatch) continue;
    const projectsIndent = (projectsMatch[1] ?? "").length;
    const inlineValue = (projectsMatch[2] ?? "").trim();
    if (inlineValue.startsWith("[")) return parseInlineProjects(inlineValue);
    if (inlineValue !== "" && !inlineValue.startsWith("#")) {
      const scalar = unquoteYamlScalar(inlineValue);
      return scalar === "" ? [] : [scalar];
    }
    const projects: string[] = [];
    for (let j = i + 1; j < end; j++) {
      const itemLine = lines[j] ?? "";
      if (itemLine.trim() === "") continue;
      const itemIndent = itemLine.match(/^\s*/)?.[0].length ?? 0;
      const itemMatch = itemLine.match(/^\s*-\s+(.*)$/) ?? itemLine.match(/^\s*-\s*$/);
      if (itemMatch && itemIndent >= projectsIndent) {
        const value = unquoteYamlScalar(itemMatch[1] ?? "");
        if (value !== "") projects.push(value);
        continue;
      }
      break;
    }
    return projects;
  }
  return [];
}

type ProvenanceCacheEntry = { mtimeMs: number; size: number; projects: string[] | null };
const provenanceCache = new Map<string, ProvenanceCacheEntry>();

function hasDelimitedFrontmatter(text: string): boolean {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if ((lines[0] ?? "").replace(/\s+$/, "") !== "---") return false;
  return lines.slice(1).some((line) => {
    const trimmed = line.trim();
    return trimmed === "---" || trimmed === "...";
  });
}

export function readSkillProvenanceProjects(filePath: string): string[] | null {
  if (typeof filePath !== "string" || filePath === "") return null;
  let stat: Stats;
  try {
    stat = statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const cached = provenanceCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.projects ? [...cached.projects] : null;
  }

  let projects: string[] | null = null;
  let fd: number | undefined;
  try {
    const length = Math.min(stat.size, MAX_SKILL_HEAD_BYTES, PROVENANCE_READ_BYTES);
    if (length <= 0) {
      projects = null;
    } else {
      const buffer = Buffer.alloc(length);
      fd = openSync(filePath, "r");
      const read = readSync(fd, buffer, 0, length, 0);
      const head = buffer.subarray(0, read).toString("utf8");
      projects = hasDelimitedFrontmatter(head) ? parseProvenanceProjects(head) : null;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The read result (or its absence) already determines the return value.
      }
    }
  }

  if (provenanceCache.has(filePath)) provenanceCache.delete(filePath);
  else if (provenanceCache.size >= PROVENANCE_CACHE_MAX) {
    const oldest = provenanceCache.keys().next().value;
    if (oldest !== undefined) provenanceCache.delete(oldest);
  }
  provenanceCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    projects: projects ? [...projects] : null,
  });
  return projects;
}

function containsManagedSkillsSegment(p: string | undefined): boolean {
  if (typeof p !== "string" || p === "") return false;
  const normalized = p.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/managed-skills/") || normalized.startsWith("managed-skills/");
}

export function isManagedSkill(meta: Partial<HostSkillMeta>): boolean {
  return (
    meta.provider === "omp-managed" ||
    meta.source === "omp-managed" ||
    containsManagedSkillsSegment(meta.filePath) ||
    containsManagedSkillsSegment(meta.baseDir)
  );
}

export function classifySkillScope(meta: Partial<HostSkillMeta>, cwd?: string): SkillScope {
  if (meta.level === "project") return "project";
  if (typeof cwd === "string" && cwd !== "") {
    if (
      (typeof meta.baseDir === "string" && meta.baseDir !== "" && pathMatchesProject(meta.baseDir, cwd)) ||
      (typeof meta.filePath === "string" && meta.filePath !== "" && pathMatchesProject(meta.filePath, cwd))
    ) {
      return "project";
    }
    if (isManagedSkill(meta) && typeof meta.filePath === "string" && meta.filePath !== "") {
      const projects = readSkillProvenanceProjects(meta.filePath);
      if (projects && projects.length > 0) {
        return projects.some((project) => pathMatchesProject(cwd, project)) ? "project" : "foreign-project";
      }
    }
  }
  return "global";
}

export function skillFamilyKey(name: string): string | null {
  if (typeof name !== "string" || name === "") return null;
  const slash = name.indexOf("/");
  if (slash >= 0) {
    const prefix = name.slice(0, slash);
    return prefix === "" ? null : `${prefix}/*`;
  }
  const separatorMatch = name.match(/[-_]/);
  if (!separatorMatch || separatorMatch.index === undefined) return null;
  const first = name.slice(0, separatorMatch.index);
  const rest = name.slice(separatorMatch.index + 1);
  if (first.length < 2 || rest === "") return null;
  return `${first}${separatorMatch[0]}*`;
}

export function skillCacheFingerprint(meta: Partial<HostSkillMeta>): string {
  let statPart = "";
  if (isManagedSkill(meta) && typeof meta.filePath === "string" && meta.filePath !== "") {
    try {
      const stat = statSync(meta.filePath);
      statPart = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      statPart = "";
    }
  }
  return [
    meta.level ?? "",
    meta.provider ?? "",
    meta.source ?? "",
    meta.baseDir ?? "",
    meta.filePath ?? "",
    statPart,
  ].join("\u001f");
}

export function planCompactSkills(
  rows: ReadonlyArray<{ name: string; description: string }>,
  metaByName: ReadonlyMap<string, Partial<HostSkillMeta>>,
  options?: { cwd?: string; minTotal?: number; minFamily?: number },
): CompactSkillPlan {
  const minTotal = options?.minTotal ?? COMPACT_MIN_TOTAL;
  const minFamily = options?.minFamily ?? COMPACT_MIN_FAMILY;
  const enriched: CatalogSkillRow[] = rows.map((row) => {
    const scope = classifySkillScope(metaByName.get(row.name) ?? {}, options?.cwd);
    const family = skillFamilyKey(row.name);
    const enrichedRow: CatalogSkillRow = { name: row.name, description: row.description, scope };
    if (family !== null) enrichedRow.family = family;
    return enrichedRow;
  });

  const globalFamilyCounts = new Map<string, number>();
  if (rows.length >= minTotal) {
    for (const row of enriched) {
      if (row.scope === "global" && row.family !== undefined) {
        globalFamilyCounts.set(row.family, (globalFamilyCounts.get(row.family) ?? 0) + 1);
      }
    }
  }

  const visible = new Set<string>();
  const folded: CatalogSkillRow[] = [];
  for (const row of enriched) {
    let isVisible: boolean;
    if (row.scope === "project") isVisible = true;
    else if (row.scope === "foreign-project") isVisible = false;
    else if (rows.length < minTotal) isVisible = true;
    else isVisible = !(row.family !== undefined && (globalFamilyCounts.get(row.family) ?? 0) >= minFamily);
    if (isVisible) visible.add(row.name);
    else folded.push(row);
  }

  type Group = { family: string; rows: CatalogSkillRow[] };
  const groups = new Map<string, Group>();
  const groupFor = (family: string): Group => {
    let group = groups.get(family);
    if (!group) {
      group = { family, rows: [] };
      groups.set(family, group);
    }
    return group;
  };
  for (const row of folded) {
    groupFor(row.family ?? "other-projects").rows.push(row);
  }
  // Merge singleton foreign-project groups into other-projects.
  for (const [family, group] of [...groups.entries()]) {
    if (family !== "other-projects" && group.rows.length === 1 && group.rows[0]?.scope === "foreign-project") {
      groups.delete(family);
      groupFor("other-projects").rows.push(...group.rows);
    }
  }

  const visibleFamilies = new Set<string>();
  for (const row of enriched) {
    if (visible.has(row.name) && row.family !== undefined) visibleFamilies.add(row.family);
  }

  const families: SkillFamilySummary[] = [...groups.values()].map((group) => ({
    family: group.family,
    count: group.rows.length,
    partial: group.family !== "other-projects" && visibleFamilies.has(group.family),
    scope:
      group.family === "other-projects" || group.rows.every((row) => row.scope === "foreign-project")
        ? "foreign-project"
        : "grouped",
  }));
  families.sort((a, b) => {
    if (a.family === "other-projects") return b.family === "other-projects" ? 0 : 1;
    if (b.family === "other-projects") return -1;
    if (b.count !== a.count) return b.count - a.count;
    return a.family < b.family ? -1 : a.family > b.family ? 1 : 0;
  });

  return { rows: enriched, visible, foldedCount: folded.length, families };
}

export function formatCompactSkillSummary(families: readonly SkillFamilySummary[], toolName: string): string {
  if (!families.length) return "";
  const items = families.map((family) =>
    family.family === "other-projects"
      ? `other-projects (${family.count})`
      : `${family.family} (${family.partial ? "+" : ""}${family.count})`,
  );
  return `Grouped/other-project skills (search via ${toolName} action=skills): ${items.join(", ")}`;
}

export function summarizeSkillFamilies(
  catalog: readonly CatalogSkillRow[],
): Array<{ family: string; count: number; scopes: SkillScope[] }> {
  const groups = new Map<string, { family: string; count: number; scopes: Set<SkillScope> }>();
  for (const row of catalog) {
    const family = row.family ?? skillFamilyKey(row.name) ?? "(ungrouped)";
    let group = groups.get(family);
    if (!group) {
      group = { family, count: 0, scopes: new Set<SkillScope>() };
      groups.set(family, group);
    }
    group.count++;
    if (row.scope !== undefined) group.scopes.add(row.scope);
  }
  return [...groups.values()]
    .filter((group) => group.count >= 2)
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.family < b.family ? -1 : a.family > b.family ? 1 : 0;
    })
    .slice(0, 20)
    .map((group) => ({ family: group.family, count: group.count, scopes: [...group.scopes] }));
}

function stemToken(token: string): string {
  if (token.length >= 6 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length >= 5 && (token.endsWith("ed") || token.endsWith("es"))) return token.slice(0, -2);
  if (token.length >= 5 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

function tokenize(text: string): string[] {
  return text
    .split(/[^a-z0-9]+/i)
    .map((token) => token.toLowerCase())
    .filter((token) => token !== "");
}

function normalizeOffset(offsetRaw: unknown): number {
  let value: number;
  if (typeof offsetRaw === "number") value = offsetRaw;
  else if (typeof offsetRaw === "string") value = Number.parseInt(offsetRaw, 10);
  else value = 0;
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function normalizeLimit(limit: number): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return 12;
  return Math.max(0, Math.trunc(limit));
}

const scopePriority = (scope: SkillScope | undefined): number =>
  scope === "project" ? 0 : scope === "foreign-project" ? 2 : 1;

export function searchSkillCatalog(
  catalog: readonly CatalogSkillRow[],
  queryRaw: unknown,
  offsetRaw: unknown = 0,
  limit = 12,
) {
  const query = typeof queryRaw === "string" ? queryRaw.trim().toLowerCase() : "";
  const offset = normalizeOffset(offsetRaw);
  const boundedLimit = normalizeLimit(limit);
  const families = summarizeSkillFamilies(catalog);

  if (query === "") {
    const ordered = catalog
      .map((row, index) => ({ row, index }))
      .sort((a, b) => scopePriority(a.row.scope) - scopePriority(b.row.scope) || a.index - b.index)
      .map((entry) => entry.row);
    return { query, total: ordered.length, offset, results: ordered.slice(offset, offset + boundedLimit), families };
  }

  const queryTokens = tokenize(query);
  const prepared = catalog.map((row, index) => {
    const nameLower = row.name.toLowerCase();
    const descLower = row.description.toLowerCase();
    const nameTokens = tokenize(nameLower);
    const descTokens = tokenize(descLower);
    return {
      row,
      index,
      nameLower,
      descLower,
      nameTokenSet: new Set(nameTokens),
      descTokenSet: new Set(descTokens),
      nameStemSet: new Set(nameTokens.map(stemToken)),
      descStemSet: new Set(descTokens.map(stemToken)),
      nameTokens,
      descTokens,
    };
  });

  const documentFrequency = new Map<string, number>();
  for (const entry of prepared) {
    const terms = new Set<string>([
      ...entry.nameTokens,
      ...entry.descTokens,
      ...entry.nameStemSet,
      ...entry.descStemSet,
    ]);
    for (const term of terms) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  }
  const totalDocs = catalog.length;
  const idf = (term: string): number => Math.log(1 + (totalDocs + 1) / ((documentFrequency.get(term) ?? 0) + 1));

  type Candidate = {
    row: CatalogSkillRow;
    index: number;
    score: number;
    exactOrPrefixName: boolean;
    matchedTokens: Set<string>;
  };
  const candidates: Candidate[] = [];
  for (const entry of prepared) {
    let score = 0;
    const exactOrPrefixName = entry.nameLower === query || entry.nameLower.startsWith(query);
    if (entry.nameLower === query) score += 20;
    else if (entry.nameLower.startsWith(query)) score += 10;

    const matchedTokens = new Set<string>();
    for (const queryToken of queryTokens) {
      const queryStem = stemToken(queryToken);
      const weight = idf(queryToken);
      let matched = false;
      if (entry.nameTokenSet.has(queryToken)) {
        score += 4 * weight;
        matched = true;
      } else if (entry.nameStemSet.has(queryStem) || entry.nameLower.includes(queryToken)) {
        score += 2.5 * weight;
        matched = true;
      }
      if (entry.descTokenSet.has(queryToken)) {
        score += 2 * weight;
        matched = true;
      } else if (entry.descStemSet.has(queryStem) || entry.descLower.includes(queryToken)) {
        score += 1.2 * weight;
        matched = true;
      }
      if (matched) matchedTokens.add(queryToken);
    }

    if (score > 0 && entry.row.scope === "project") score += 0.5;
    if (score > 0) {
      candidates.push({ row: entry.row, index: entry.index, score, exactOrPrefixName, matchedTokens });
    }
  }

  const tokenMatchCounts = new Map<string, number>();
  for (const candidate of candidates) {
    for (const token of candidate.matchedTokens) {
      tokenMatchCounts.set(token, (tokenMatchCounts.get(token) ?? 0) + 1);
    }
  }
  const ubiquityThreshold = Math.max(3, Math.floor(totalDocs * 0.4));

  for (const candidate of candidates) {
    const matchedCount = candidate.matchedTokens.size;
    let matchedDistinctive = 0;
    for (const token of candidate.matchedTokens) {
      if ((tokenMatchCounts.get(token) ?? 0) <= ubiquityThreshold) matchedDistinctive++;
    }
    if (queryTokens.length >= 2) {
      candidate.score += 4 * (matchedCount / queryTokens.length);
      candidate.score += 2.5 * matchedDistinctive;
      if (matchedDistinctive >= 2) candidate.score += 2;
      if (matchedCount === queryTokens.length) candidate.score += 3;
    }
  }

  const hasMultiTokenMatch = candidates.some((candidate) => candidate.matchedTokens.size >= 2);
  let filtered = candidates;
  if (queryTokens.length >= 2 && hasMultiTokenMatch) {
    filtered = candidates.filter((candidate) => {
      const matchedCount = candidate.matchedTokens.size;
      if (matchedCount >= 2 || candidate.exactOrPrefixName) return true;
      if (matchedCount !== 1) return true;
      // Drop single-token noise when genuine multi-token matches exist.
      if (queryTokens.length >= 3) return false;
      const onlyToken = candidate.matchedTokens.values().next().value as string;
      return (tokenMatchCounts.get(onlyToken) ?? 0) <= ubiquityThreshold;
    });
  }

  filtered.sort((a, b) => b.score - a.score || a.index - b.index);
  const matched = filtered.map((entry) => entry.row);
  return {
    query,
    total: matched.length,
    offset,
    results: matched.slice(offset, offset + boundedLimit),
    families,
  };
}
