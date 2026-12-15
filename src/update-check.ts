// Release update checker: checks GitHub Releases (cached 24h with ETag),
// detects how omp-freehand was installed in OMP, and formats the exact
// upgrade command for the user. Never throws or blocks startup.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PLUGIN_NAME, VERSION } from "./settings.ts";

export const UPDATE_REPO = "nocthulhu/omp-freehand";
export const DEFAULT_MARKETPLACE = "freehand-marketplace";
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_CHECK_TIMEOUT_MS = 4000;
export const RELEASES_API_URL = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
export const RELEASES_WEB_URL = `https://github.com/${UPDATE_REPO}/releases/latest`;
export const NO_UPDATE_CHECK_ENV = "OMP_FREEHAND_NO_UPDATE_CHECK";

export type InstallSource =
  | { kind: "marketplace"; catalog: string; pluginId: string }
  | { kind: "github"; spec: string; baseSpec: string; pinned: boolean }
  | { kind: "npm"; spec: string }
  | { kind: "link"; path: string }
  | { kind: "unknown" };

export type UpdateCache = {
  checkedAt: number;
  latestVersion?: string;
  releaseUrl?: string;
  etag?: string;
  notifiedVersion?: string;
  notifiedAt?: number;
};

export type UpdateCheckResult = {
  status: "update-available" | "up-to-date" | "error" | "disabled";
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  installSource: InstallSource;
  upgradeCommand?: string;
  cached?: boolean;
  suppressed?: boolean;
  error?: string;
};

export type UpdateCheckOptions = {
  force?: boolean;
  currentVersion?: string;
  now?: () => number;
  ttlMs?: number;
  timeoutMs?: number;
  cachePath?: string | null;
  pluginRoot?: string;
  ompPluginsDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
};

export type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly (string | number)[];
};

/** Parse a semver string (optional leading "v"); returns null when malformed. */
export function parseSemver(raw: unknown): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const prerelease = match[4] ? match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [];
  return { major, minor, patch, prerelease };
}

/** Standard SemVer 2.0.0 ordering: returns -1, 0, or 1 (null if either is invalid). */
export function compareSemver(a: unknown, b: unknown): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    if (typeof ai === "number" && typeof bi === "number") return ai < bi ? -1 : 1;
    if (typeof ai === "number") return -1;
    if (typeof bi === "number") return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(latest: unknown, current: unknown): boolean {
  return compareSemver(latest, current) === 1;
}

function normalizePath(p: string, platform = process.platform): string {
  const resolved = resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isInsideDir(target: string, parent: string, platform = process.platform): boolean {
  const t = normalizePath(target, platform);
  const p = normalizePath(parent, platform);
  return t === p || t.startsWith(`${p}/`);
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function defaultPluginRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export function defaultOmpPluginsDir(home = homedir()): string {
  return join(home, ".omp", "plugins");
}

export function defaultUpdateCachePath(home = homedir()): string {
  return join(home, ".omp", "agent", "cache", `${PLUGIN_NAME}-update-check.json`);
}

/** Detect how omp-freehand is installed in OMP so update guidance names the exact CLI command. */
export function detectInstallSource(
  pluginRoot = defaultPluginRoot(),
  ompPluginsDir = defaultOmpPluginsDir(),
  platform = process.platform,
): InstallSource {
  const normalizedRoot = normalizePath(pluginRoot, platform);
  const realRoot = safeRealpath(pluginRoot);
  const normalizedRealRoot = normalizePath(realRoot, platform);

  // 1. OMP Marketplace install: installed_plugins.json entry or cache/plugins/<catalog>___omp-freehand___*
  const installed = readJsonFile(join(ompPluginsDir, "installed_plugins.json"));
  const plugins =
    installed &&
    typeof installed === "object" &&
    "plugins" in installed &&
    installed.plugins &&
    typeof installed.plugins === "object"
      ? installed.plugins
      : undefined;
  if (plugins) {
    const prefix = `${PLUGIN_NAME}@`;
    for (const [pluginId, rawEntries] of Object.entries(plugins)) {
      if (!pluginId.startsWith(prefix)) continue;
      const catalog = pluginId.slice(prefix.length).trim();
      if (!catalog) continue;
      const entries = Array.isArray(rawEntries) ? rawEntries : [];
      const matched = entries.some(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          "installPath" in entry &&
          typeof entry.installPath === "string" &&
          normalizePath(safeRealpath(entry.installPath), platform) === normalizedRealRoot,
      );
      if (matched) return { kind: "marketplace", catalog, pluginId };
    }
  }
  const cacheMatch = /\/cache\/plugins\/([^/]+)___omp-freehand___/i.exec(resolve(realRoot).replace(/\\/g, "/"));
  if (cacheMatch?.[1]) {
    const catalog = cacheMatch[1];
    return { kind: "marketplace", catalog, pluginId: `${PLUGIN_NAME}@${catalog}` };
  }

  // 2. Local linked checkout: symlink in ~/.omp/plugins/node_modules/omp-freehand, file:/link: spec, or external git repo
  const nmPath = join(ompPluginsDir, "node_modules", PLUGIN_NAME);
  try {
    if (lstatSync(nmPath).isSymbolicLink() && normalizePath(safeRealpath(nmPath), platform) === normalizedRealRoot) {
      return { kind: "link", path: realRoot };
    }
  } catch {
    /* not present in node_modules */
  }

  const pkg = readJsonFile(join(ompPluginsDir, "package.json"));
  const deps =
    pkg && typeof pkg === "object" && "dependencies" in pkg && pkg.dependencies && typeof pkg.dependencies === "object"
      ? pkg.dependencies
      : undefined;
  const specEntry = deps ? Object.entries(deps).find(([name]) => name === PLUGIN_NAME)?.[1] : undefined;
  const spec = typeof specEntry === "string" ? specEntry.trim() : "";
  if (/^(?:file:|link:)/i.test(spec)) {
    return { kind: "link", path: realRoot };
  }

  // 3. Direct GitHub install in ~/.omp/plugins/package.json
  if (/^(?:github:|https?:\/\/github\.com\/|git\+https?:\/\/github\.com\/)/i.test(spec)) {
    const hash = spec.indexOf("#");
    const pinned = hash !== -1 && hash < spec.length - 1;
    const baseSpec = pinned ? spec.slice(0, hash) : spec;
    return { kind: "github", spec, baseSpec, pinned };
  }

  // 4. npm package install inside ~/.omp/plugins
  if (
    spec &&
    (isInsideDir(normalizedRoot, ompPluginsDir, platform) || isInsideDir(realRoot, ompPluginsDir, platform))
  ) {
    return { kind: "npm", spec };
  }

  // 5. Running from an external checkout (e.g. omp plugin link or -e path)
  if (!isInsideDir(realRoot, ompPluginsDir, platform) && existsSync(join(realRoot, ".git"))) {
    return { kind: "link", path: realRoot };
  }

  return { kind: "unknown" };
}

/** Exact CLI command the user should run to update Freehand for their installation method. */
export function upgradeCommandFor(source: InstallSource, latestVersion?: string): string {
  switch (source.kind) {
    case "marketplace":
      return `omp plugin upgrade ${source.pluginId}`;
    case "github":
      return source.pinned && latestVersion
        ? `omp plugin install ${source.baseSpec}#v${latestVersion.replace(/^v/i, "")}`
        : `omp plugin install ${source.spec}`;
    case "npm":
      return `omp plugin upgrade ${PLUGIN_NAME}`;
    case "link":
      return `git -C ${source.path} pull`;
    case "unknown":
      return `omp plugin upgrade ${PLUGIN_NAME}@${DEFAULT_MARKETPLACE}`;
  }
}

export function describeInstallSource(source: InstallSource): string {
  switch (source.kind) {
    case "marketplace":
      return `marketplace (${source.pluginId})`;
    case "github":
      return `GitHub (${source.spec})`;
    case "npm":
      return `npm (${source.spec})`;
    case "link":
      return `linked checkout (${source.path})`;
    case "unknown":
      return "unknown";
  }
}

export function readUpdateCache(cachePath: string): UpdateCache | undefined {
  const data = readJsonFile(cachePath);
  if (!data || typeof data !== "object" || !("checkedAt" in data)) return undefined;
  if (typeof data.checkedAt !== "number" || !Number.isFinite(data.checkedAt)) return undefined;
  const latestVersion =
    "latestVersion" in data && typeof data.latestVersion === "string" ? data.latestVersion : undefined;
  const releaseUrl = "releaseUrl" in data && typeof data.releaseUrl === "string" ? data.releaseUrl : undefined;
  const etag = "etag" in data && typeof data.etag === "string" ? data.etag : undefined;
  const notifiedVersion =
    "notifiedVersion" in data && typeof data.notifiedVersion === "string" ? data.notifiedVersion : undefined;
  const notifiedAt =
    "notifiedAt" in data && typeof data.notifiedAt === "number" && Number.isFinite(data.notifiedAt)
      ? data.notifiedAt
      : undefined;
  return { checkedAt: data.checkedAt, latestVersion, releaseUrl, etag, notifiedVersion, notifiedAt };
}

export function writeUpdateCache(cachePath: string, cache: UpdateCache): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  } catch {
    /* best-effort cache persistence */
  }
}

type ReleaseFetchResult =
  | { kind: "release"; version: string; releaseUrl: string; etag?: string }
  | { kind: "not-modified"; etag?: string }
  | { kind: "error"; message: string };

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function versionFromReleaseLocation(location: string | null): { version: string; releaseUrl: string } | null {
  if (!location) return null;
  const match = /\/releases\/tag\/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i.exec(location);
  if (!match?.[1]) return null;
  const parsed = parseSemver(match[1]);
  if (!parsed || parsed.prerelease.length > 0) return null;
  const version = match[1];
  const releaseUrl = location.startsWith("http")
    ? location
    : `https://github.com/${UPDATE_REPO}/releases/tag/v${version}`;
  return { version, releaseUrl };
}

async function fetchLatestViaRedirect(fetchImpl: typeof fetch, timeoutMs: number): Promise<ReleaseFetchResult> {
  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      RELEASES_WEB_URL,
      {
        method: "GET",
        redirect: "manual",
        headers: { "User-Agent": `${PLUGIN_NAME}/${VERSION}` },
      },
      timeoutMs,
    );
    const extracted = versionFromReleaseLocation(response.headers.get("location") ?? response.url);
    if (extracted) {
      return { kind: "release", version: extracted.version, releaseUrl: extracted.releaseUrl };
    }
    return { kind: "error", message: `Unexpected release redirect (HTTP ${response.status})` };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

export async function fetchLatestRelease(
  options: { etag?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<ReleaseFetchResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return { kind: "error", message: "fetch is unavailable" };
  const timeoutMs = options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": `${PLUGIN_NAME}/${VERSION}`,
  };
  if (options.etag) headers["If-None-Match"] = options.etag;

  try {
    const response = await fetchWithTimeout(fetchImpl, RELEASES_API_URL, { method: "GET", headers }, timeoutMs);
    if (response.status === 304) {
      return { kind: "not-modified", etag: response.headers.get("etag") ?? options.etag };
    }
    if (response.status === 403 || response.status === 429) {
      // Unauthenticated GitHub API rate limit: fall back to the web /releases/latest redirect.
      return fetchLatestViaRedirect(fetchImpl, timeoutMs);
    }
    if (!response.ok) {
      return { kind: "error", message: `GitHub API returned HTTP ${response.status}` };
    }
    const body: unknown = await response.json();
    if (!body || typeof body !== "object") {
      return { kind: "error", message: "Invalid JSON from GitHub Releases API" };
    }
    if (("draft" in body && body.draft === true) || ("prerelease" in body && body.prerelease === true)) {
      return { kind: "error", message: "Latest GitHub release is a draft or prerelease" };
    }
    const tag = "tag_name" in body && typeof body.tag_name === "string" ? body.tag_name.trim() : "";
    const parsed = parseSemver(tag);
    if (!parsed) {
      return { kind: "error", message: `Unrecognized release tag: ${JSON.stringify(tag)}` };
    }
    const version = tag.replace(/^v/i, "");
    const releaseUrl =
      "html_url" in body && typeof body.html_url === "string" && body.html_url.trim()
        ? body.html_url.trim()
        : `https://github.com/${UPDATE_REPO}/releases/tag/v${version}`;
    return {
      kind: "release",
      version,
      releaseUrl,
      etag: response.headers.get("etag") ?? undefined,
    };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

export async function checkForUpdate(options: UpdateCheckOptions = {}): Promise<UpdateCheckResult> {
  const currentVersion = options.currentVersion ?? VERSION;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? UPDATE_CHECK_TTL_MS;
  const env = options.env ?? process.env;
  const installSource = detectInstallSource(options.pluginRoot, options.ompPluginsDir);

  if (!options.force && env[NO_UPDATE_CHECK_ENV] === "1") {
    return { status: "disabled", currentVersion, installSource };
  }

  const cachePath = options.cachePath === null ? null : (options.cachePath ?? defaultUpdateCachePath());
  const existing = cachePath ? readUpdateCache(cachePath) : undefined;
  const ts = now();

  const buildResult = (
    latestVersion: string,
    releaseUrl: string | undefined,
    cached: boolean,
    cacheToSave?: UpdateCache,
  ): UpdateCheckResult => {
    if (!isNewerVersion(latestVersion, currentVersion)) {
      if (cachePath && cacheToSave) writeUpdateCache(cachePath, cacheToSave);
      return {
        status: "up-to-date",
        currentVersion,
        latestVersion,
        releaseUrl,
        installSource,
        cached,
      };
    }
    const recentlyNotified =
      !options.force &&
      existing?.notifiedVersion === latestVersion &&
      typeof existing.notifiedAt === "number" &&
      ts - existing.notifiedAt < ttlMs;
    if (cachePath && cacheToSave) {
      const nextCache: UpdateCache = recentlyNotified
        ? { ...cacheToSave, notifiedVersion: existing?.notifiedVersion, notifiedAt: existing?.notifiedAt }
        : { ...cacheToSave, notifiedVersion: latestVersion, notifiedAt: ts };
      writeUpdateCache(cachePath, nextCache);
    } else if (cachePath && !recentlyNotified && existing) {
      writeUpdateCache(cachePath, { ...existing, notifiedVersion: latestVersion, notifiedAt: ts });
    }
    return {
      status: "update-available",
      currentVersion,
      latestVersion,
      releaseUrl,
      installSource,
      upgradeCommand: upgradeCommandFor(installSource, latestVersion),
      cached,
      suppressed: recentlyNotified,
    };
  };

  if (!options.force && existing?.latestVersion && ts - existing.checkedAt < ttlMs) {
    return buildResult(existing.latestVersion, existing.releaseUrl, true);
  }

  const fetched = await fetchLatestRelease({
    etag: options.force ? undefined : existing?.etag,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });

  if (fetched.kind === "not-modified" && existing?.latestVersion) {
    return buildResult(existing.latestVersion, existing.releaseUrl, true, {
      ...existing,
      checkedAt: ts,
      etag: fetched.etag ?? existing.etag,
    });
  }

  if (fetched.kind === "release") {
    return buildResult(fetched.version, fetched.releaseUrl, false, {
      checkedAt: ts,
      latestVersion: fetched.version,
      releaseUrl: fetched.releaseUrl,
      etag: fetched.etag,
      notifiedVersion: existing?.notifiedVersion,
      notifiedAt: existing?.notifiedAt,
    });
  }

  return {
    status: "error",
    currentVersion,
    installSource,
    error: fetched.kind === "error" ? fetched.message : "Unable to determine latest Freehand version",
  };
}

/** Concise notification shown automatically when a newer release is available. */
export function formatUpdateNotification(result: UpdateCheckResult, verbose = false): string {
  if (result.status === "update-available" && result.latestVersion) {
    const cmd = result.upgradeCommand ?? upgradeCommandFor(result.installSource, result.latestVersion);
    const tail =
      result.installSource.kind === "link"
        ? `Update your linked checkout (${cmd}) and restart OMP.`
        : result.installSource.kind === "unknown"
          ? `Run: ${cmd} (or omp plugin install github:${UPDATE_REPO}) — then restart OMP.`
          : `Run: ${cmd} — then restart OMP.`;
    const releaseLine = verbose && result.releaseUrl ? ` Release: ${result.releaseUrl}` : "";
    return `Freehand ${result.latestVersion} is available (installed: ${result.currentVersion}). ${tail}${releaseLine}`;
  }
  if (result.status === "up-to-date") {
    const latest = result.latestVersion ? ` (latest: ${result.latestVersion})` : "";
    return `Freehand ${result.currentVersion} is up to date${latest}. Install: ${describeInstallSource(result.installSource)}.`;
  }
  if (result.status === "disabled") {
    return `Freehand automatic update checks are disabled (${NO_UPDATE_CHECK_ENV}=1). Current version: ${result.currentVersion}.`;
  }
  return `Freehand update check failed: ${result.error ?? "unknown error"}. Current version: ${result.currentVersion}.`;
}
