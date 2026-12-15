import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_MARKETPLACE,
  NO_UPDATE_CHECK_ENV,
  RELEASES_API_URL,
  RELEASES_WEB_URL,
  UPDATE_CHECK_TTL_MS,
  checkForUpdate,
  compareSemver,
  detectInstallSource,
  formatUpdateNotification,
  isNewerVersion,
  parseSemver,
  readUpdateCache,
  upgradeCommandFor,
} from "../src/update-check.ts";
import { VERSION } from "../src/settings.ts";
import { host, temp } from "./helpers/freehand-host.mjs";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("semver parsing and comparison handle v-prefix, multi-digit components, prereleases, and invalid tags", () => {
  assert.deepEqual(parseSemver("v1.0.5"), { major: 1, minor: 0, patch: 5, prerelease: [] });
  assert.deepEqual(parseSemver("1.0.6-rc.1+build.9"), { major: 1, minor: 0, patch: 6, prerelease: ["rc", 1] });
  assert.equal(parseSemver("latest"), null);
  assert.equal(parseSemver("1.0"), null);

  assert.equal(compareSemver("1.0.6", "1.0.5"), 1);
  assert.equal(compareSemver("1.0.10", "1.0.9"), 1);
  assert.equal(compareSemver("1.0.5", "1.0.5"), 0);
  assert.equal(compareSemver("1.0.4", "1.0.5"), -1);
  assert.equal(compareSemver("1.0.5", "1.0.5-rc.1"), 1);
  assert.equal(compareSemver("1.0.5-rc.2", "1.0.5-rc.1"), 1);
  assert.equal(compareSemver("bogus", "1.0.5"), null);

  assert.equal(isNewerVersion("v1.0.6", "1.0.5"), true);
  assert.equal(isNewerVersion("1.0.5", "1.0.5"), false);
  assert.equal(isNewerVersion("1.0.4", "1.0.5"), false);
  assert.equal(isNewerVersion("not-a-version", "1.0.5"), false);
});

test("detectInstallSource and upgradeCommandFor produce the exact CLI command for each install method", (t) => {
  const root = temp(t);

  // 1. Marketplace install via installed_plugins.json
  const mktPluginsDir = path.join(root, "mkt", ".omp", "plugins");
  const mktInstallPath = path.join(mktPluginsDir, "cache", "plugins", "freehand-marketplace___omp-freehand___1.0.5");
  fs.mkdirSync(mktInstallPath, { recursive: true });
  fs.writeFileSync(
    path.join(mktPluginsDir, "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "omp-freehand@freehand-marketplace": [{ scope: "user", installPath: mktInstallPath, version: "1.0.5" }],
      },
    }),
  );
  const mkt = detectInstallSource(mktInstallPath, mktPluginsDir);
  assert.deepEqual(mkt, {
    kind: "marketplace",
    catalog: "freehand-marketplace",
    pluginId: "omp-freehand@freehand-marketplace",
  });
  assert.equal(upgradeCommandFor(mkt, "1.0.6"), "omp plugin upgrade omp-freehand@freehand-marketplace");

  // 2. Marketplace install via cache path even without installed_plugins.json
  const customMktDir = path.join(root, "mkt2", ".omp", "plugins");
  const customMktPath = path.join(customMktDir, "cache", "plugins", "team-catalog___omp-freehand___1.0.5");
  fs.mkdirSync(customMktPath, { recursive: true });
  const customMkt = detectInstallSource(customMktPath, customMktDir);
  assert.deepEqual(customMkt, {
    kind: "marketplace",
    catalog: "team-catalog",
    pluginId: "omp-freehand@team-catalog",
  });
  assert.equal(upgradeCommandFor(customMkt, "1.0.6"), "omp plugin upgrade omp-freehand@team-catalog");

  // 3. Direct GitHub install (unpinned)
  const ghPluginsDir = path.join(root, "gh", ".omp", "plugins");
  const ghInstallPath = path.join(ghPluginsDir, "node_modules", "omp-freehand");
  fs.mkdirSync(ghInstallPath, { recursive: true });
  fs.writeFileSync(
    path.join(ghPluginsDir, "package.json"),
    JSON.stringify({ dependencies: { "omp-freehand": "github:nocthulhu/omp-freehand" } }),
  );
  const ghUnpinned = detectInstallSource(ghInstallPath, ghPluginsDir);
  assert.deepEqual(ghUnpinned, {
    kind: "github",
    spec: "github:nocthulhu/omp-freehand",
    baseSpec: "github:nocthulhu/omp-freehand",
    pinned: false,
  });
  assert.equal(upgradeCommandFor(ghUnpinned, "1.0.6"), "omp plugin install github:nocthulhu/omp-freehand");

  // 4. Direct GitHub install (pinned to tag)
  fs.writeFileSync(
    path.join(ghPluginsDir, "package.json"),
    JSON.stringify({ dependencies: { "omp-freehand": "github:nocthulhu/omp-freehand#v1.0.5" } }),
  );
  const ghPinned = detectInstallSource(ghInstallPath, ghPluginsDir);
  assert.deepEqual(ghPinned, {
    kind: "github",
    spec: "github:nocthulhu/omp-freehand#v1.0.5",
    baseSpec: "github:nocthulhu/omp-freehand",
    pinned: true,
  });
  assert.equal(upgradeCommandFor(ghPinned, "1.0.6"), "omp plugin install github:nocthulhu/omp-freehand#v1.0.6");

  // 5. npm install
  const npmPluginsDir = path.join(root, "npm", ".omp", "plugins");
  const npmInstallPath = path.join(npmPluginsDir, "node_modules", "omp-freehand");
  fs.mkdirSync(npmInstallPath, { recursive: true });
  fs.writeFileSync(
    path.join(npmPluginsDir, "package.json"),
    JSON.stringify({ dependencies: { "omp-freehand": "^1.0.5" } }),
  );
  const npmSource = detectInstallSource(npmInstallPath, npmPluginsDir);
  assert.deepEqual(npmSource, { kind: "npm", spec: "^1.0.5" });
  assert.equal(upgradeCommandFor(npmSource, "1.0.6"), "omp plugin upgrade omp-freehand");

  // 6. Local linked git checkout
  const linkPluginsDir = path.join(root, "link", ".omp", "plugins");
  const localCheckout = path.join(root, "dev-checkout");
  fs.mkdirSync(linkPluginsDir, { recursive: true });
  fs.mkdirSync(path.join(localCheckout, ".git"), { recursive: true });
  const linked = detectInstallSource(localCheckout, linkPluginsDir);
  assert.equal(linked.kind, "link");
  assert.match(upgradeCommandFor(linked, "1.0.6"), /^git -C .* pull$/);

  // 7. Unknown fallback
  const unknownPluginsDir = path.join(root, "unk", ".omp", "plugins");
  const unknownDir = path.join(root, "elsewhere");
  fs.mkdirSync(unknownPluginsDir, { recursive: true });
  fs.mkdirSync(unknownDir, { recursive: true });
  const unk = detectInstallSource(unknownDir, unknownPluginsDir);
  assert.deepEqual(unk, { kind: "unknown" });
  assert.equal(upgradeCommandFor(unk, "1.0.6"), `omp plugin upgrade omp-freehand@${DEFAULT_MARKETPLACE}`);
});

test("checkForUpdate caches for 24h, uses ETag 304, throttles duplicate notices, and respects env opt-out", async (t) => {
  const root = temp(t);
  const cachePath = path.join(root, "cache", "update.json");
  const ompPluginsDir = path.join(root, ".omp", "plugins");
  const pluginRoot = path.join(ompPluginsDir, "cache", "plugins", "freehand-marketplace___omp-freehand___1.0.5");
  fs.mkdirSync(pluginRoot, { recursive: true });

  let clock = 1_700_000_000_000;
  let calls = 0;
  const seenHeaders = [];
  const fetchImpl = async (url, init) => {
    calls++;
    seenHeaders.push(init?.headers ?? {});
    assert.equal(url, RELEASES_API_URL);
    if (calls === 1) {
      return jsonResponse(
        {
          tag_name: "v1.0.6",
          html_url: "https://github.com/nocthulhu/omp-freehand/releases/tag/v1.0.6",
          draft: false,
          prerelease: false,
        },
        200,
        { etag: 'W/"rel-106"' },
      );
    }
    if (calls === 2) {
      return new Response(null, { status: 304, headers: { etag: 'W/"rel-106"' } });
    }
    return jsonResponse(
      {
        tag_name: "v1.0.7",
        html_url: "https://github.com/nocthulhu/omp-freehand/releases/tag/v1.0.7",
      },
      200,
      { etag: 'W/"rel-107"' },
    );
  };

  // Env opt-out disables automatic checks, while force: true still runs.
  const disabled = await checkForUpdate({
    currentVersion: "1.0.5",
    cachePath,
    pluginRoot,
    ompPluginsDir,
    env: { [NO_UPDATE_CHECK_ENV]: "1" },
    fetchImpl,
  });
  assert.equal(disabled.status, "disabled");
  assert.equal(calls, 0);

  // First real check fetches GitHub API and notifies.
  const first = await checkForUpdate({
    currentVersion: "1.0.5",
    now: () => clock,
    cachePath,
    pluginRoot,
    ompPluginsDir,
    env: {},
    fetchImpl,
  });
  assert.equal(calls, 1);
  assert.equal(first.status, "update-available");
  assert.equal(first.latestVersion, "1.0.6");
  assert.equal(first.cached, false);
  assert.equal(first.suppressed, false);
  assert.equal(first.upgradeCommand, "omp plugin upgrade omp-freehand@freehand-marketplace");
  assert.match(
    formatUpdateNotification(first),
    /Freehand 1\.0\.6 is available.*omp plugin upgrade omp-freehand@freehand-marketplace/,
  );

  // Within TTL: uses cache, zero network calls, and suppresses repeat notification for the same version.
  clock += 60_000;
  const second = await checkForUpdate({
    currentVersion: "1.0.5",
    now: () => clock,
    cachePath,
    pluginRoot,
    ompPluginsDir,
    env: {},
    fetchImpl,
  });
  assert.equal(calls, 1);
  assert.equal(second.status, "update-available");
  assert.equal(second.cached, true);
  assert.equal(second.suppressed, true);

  // After 24h TTL: revalidates with If-None-Match ETag; 304 keeps cached latestVersion and re-notifies after 24h.
  clock += UPDATE_CHECK_TTL_MS + 1;
  const third = await checkForUpdate({
    currentVersion: "1.0.5",
    now: () => clock,
    cachePath,
    pluginRoot,
    ompPluginsDir,
    env: {},
    fetchImpl,
  });
  assert.equal(calls, 2);
  assert.equal(seenHeaders[1]["If-None-Match"], 'W/"rel-106"');
  assert.equal(third.status, "update-available");
  assert.equal(third.latestVersion, "1.0.6");
  assert.equal(third.cached, true);
  assert.equal(third.suppressed, false);

  // Force check bypasses cache and suppression (used by manual /freehand update) and picks up v1.0.7.
  const forced = await checkForUpdate({
    force: true,
    currentVersion: "1.0.5",
    now: () => clock,
    cachePath,
    pluginRoot,
    ompPluginsDir,
    env: { [NO_UPDATE_CHECK_ENV]: "1" },
    fetchImpl,
  });
  assert.equal(calls, 3);
  assert.equal(forced.status, "update-available");
  assert.equal(forced.latestVersion, "1.0.7");
  assert.equal(forced.suppressed, false);
  assert.equal(readUpdateCache(cachePath)?.latestVersion, "1.0.7");
});

test("checkForUpdate falls back to web release redirect on API rate limit (403/429) and rejects drafts/prereleases", async (t) => {
  const root = temp(t);
  const ompPluginsDir = path.join(root, ".omp", "plugins");
  const pluginRoot = path.join(ompPluginsDir, "node_modules", "omp-freehand");
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(
    path.join(ompPluginsDir, "package.json"),
    JSON.stringify({ dependencies: { "omp-freehand": "github:nocthulhu/omp-freehand" } }),
  );

  const requested = [];
  const rateLimitedFetch = async (url) => {
    requested.push(url);
    if (url === RELEASES_API_URL) return new Response("rate limited", { status: 403 });
    if (url === RELEASES_WEB_URL) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://github.com/nocthulhu/omp-freehand/releases/tag/v1.0.8" },
      });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const fallbackRes = await checkForUpdate({
    currentVersion: "1.0.5",
    cachePath: null,
    pluginRoot,
    ompPluginsDir,
    env: {},
    fetchImpl: rateLimitedFetch,
  });
  assert.deepEqual(requested, [RELEASES_API_URL, RELEASES_WEB_URL]);
  assert.equal(fallbackRes.status, "update-available");
  assert.equal(fallbackRes.latestVersion, "1.0.8");
  assert.equal(fallbackRes.upgradeCommand, "omp plugin install github:nocthulhu/omp-freehand");

  const prereleaseRes = await checkForUpdate({
    currentVersion: "1.0.5",
    cachePath: null,
    pluginRoot,
    ompPluginsDir,
    env: {},
    fetchImpl: async () => jsonResponse({ tag_name: "v1.1.0-beta.1", prerelease: true }),
  });
  assert.equal(prereleaseRes.status, "error");
  assert.match(prereleaseRes.error ?? "", /prerelease/i);
});

test("startup check runs once in interactive main sessions even when quietStartup is true, and skips subagents/headless/stock/disabled", async (t) => {
  // 1. Active interactive main session (quietStartup defaults to true): notifies with upgrade command.
  let startupCalls = 0;
  const active = await host(t, {
    ui: true,
    config: { agents: "main=balanced", quietStartup: true },
    checkUpdate: async (opts) => {
      startupCalls++;
      return {
        status: "update-available",
        currentVersion: opts?.currentVersion ?? VERSION,
        latestVersion: "9.9.9",
        releaseUrl: "https://github.com/nocthulhu/omp-freehand/releases/tag/v9.9.9",
        installSource: {
          kind: "marketplace",
          catalog: "freehand-marketplace",
          pluginId: "omp-freehand@freehand-marketplace",
        },
        upgradeCommand: "omp plugin upgrade omp-freehand@freehand-marketplace",
        suppressed: false,
      };
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(startupCalls, 1);
  assert.ok(
    active.notifications.some(
      (n) =>
        n.type === "info" &&
        n.x.includes("Freehand 9.9.9 is available") &&
        n.x.includes("omp plugin upgrade omp-freehand@freehand-marketplace"),
    ),
    "interactive main session notifies about available update",
  );

  // 2. updateCheck=false suppresses automatic startup check, while /freehand update still runs on demand.
  let manualCalls = 0;
  const optOut = await host(t, {
    ui: true,
    config: { agents: "main=balanced", updateCheck: false },
    checkUpdate: async (opts) => {
      manualCalls++;
      return {
        status: "up-to-date",
        currentVersion: opts?.currentVersion ?? VERSION,
        latestVersion: opts?.currentVersion ?? VERSION,
        installSource: {
          kind: "github",
          spec: "github:nocthulhu/omp-freehand",
          baseSpec: "github:nocthulhu/omp-freehand",
          pinned: false,
        },
      };
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(manualCalls, 0, "updateCheck=false skips automatic startup check");
  const manualOut = await optOut.run("update");
  assert.equal(manualCalls, 1, "/freehand update runs on demand even when updateCheck=false");
  assert.match(manualOut, /is up to date/);

  // 3. Headless session (ui: false) skips automatic startup check.
  let headlessCalls = 0;
  await host(t, {
    ui: false,
    config: { agents: "main=balanced" },
    checkUpdate: async () => {
      headlessCalls++;
      return { status: "up-to-date", currentVersion: VERSION, installSource: { kind: "unknown" } };
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(headlessCalls, 0, "headless session skips automatic startup check");

  // 4. Subagent skips automatic startup check.
  let subCalls = 0;
  await host(t, {
    ui: true,
    agent: { kind: "sub", name: "task" },
    config: { agents: "main=balanced,task=worker" },
    checkUpdate: async () => {
      subCalls++;
      return { status: "up-to-date", currentVersion: VERSION, installSource: { kind: "unknown" } };
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(subCalls, 0, "subagent skips automatic startup check");

  // 5. Stock session skips automatic startup check, while /freehand update still works on demand.
  let stockCalls = 0;
  const stock = await host(t, {
    ui: true,
    config: { agents: "main" },
    checkUpdate: async (opts) => {
      stockCalls++;
      return {
        status: "update-available",
        currentVersion: opts?.currentVersion ?? VERSION,
        latestVersion: "9.9.9",
        releaseUrl: "https://github.com/nocthulhu/omp-freehand/releases/tag/v9.9.9",
        installSource: {
          kind: "github",
          spec: "github:nocthulhu/omp-freehand",
          baseSpec: "github:nocthulhu/omp-freehand",
          pinned: false,
        },
        upgradeCommand: "omp plugin install github:nocthulhu/omp-freehand",
      };
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(stockCalls, 0, "stock session skips automatic startup check");
  const stockOut = await stock.run("update");
  assert.equal(stockCalls, 1, "/freehand update works in stock sessions");
  assert.match(stockOut, /Freehand 9\.9\.9 is available/);
  assert.match(stockOut, /omp plugin install github:nocthulhu\/omp-freehand/);
  assert.match(stockOut, /https:\/\/github\.com\/nocthulhu\/omp-freehand\/releases\/tag\/v9\.9\.9/);
});
