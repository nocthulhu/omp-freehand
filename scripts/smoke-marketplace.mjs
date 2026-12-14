#!/usr/bin/env node
// Marketplace install smoke test for a packed OMP plugin tarball.
//
// Requires a real `omp` on PATH. Runs only plugin/config commands, never a
// model, in a throwaway HOME/profile. Usage:
//
//   node scripts/smoke-marketplace.mjs <path-to-tgz>
//
// Set SMOKE_KEEP=1 to keep the temporary directory (useful when debugging).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PROFILE = "fhpacked";
const CONFIG_KEY = "agents";
const CONFIG_VALUE = "main=balanced";
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

const requestedTimeout = Number(process.env.SMOKE_TIMEOUT_MS);
const COMMAND_TIMEOUT_MS =
  Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : DEFAULT_TIMEOUT_MS;

function usage(stream = process.stdout) {
  stream.write(
    [
      "Usage: node scripts/smoke-marketplace.mjs <path-to-tgz>",
      "",
      "Extracts a packed OMP plugin, registers its local marketplace in an",
      "isolated HOME/profile, discovers and installs it, verifies the listed",
      "version and native plugin config, then uninstalls it. Needs `omp` on PATH.",
      "No model calls are made. Set SMOKE_KEEP=1 to keep the temp directory.",
      "",
    ].join("\n"),
  );
}

function truncate(text, limit = 4_000) {
  const value = String(text ?? "");
  return value.length > limit ? `${value.slice(0, limit)}\n... [truncated]` : value;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertIncludes(haystack, needle, label) {
  assert(String(haystack).includes(needle), `${label} did not mention ${JSON.stringify(needle)}`);
}

function readJson(path, label) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${label} at ${path}: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Could not parse ${label} at ${path}: ${error.message}`);
  }
}

function parseJsonOutput(text, label) {
  const raw = String(text ?? "").trim();
  try {
    return JSON.parse(raw);
  } catch {
    // Some omp versions print a notice before the JSON document.
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {
        // Fall through to the useful error below.
      }
    }
    throw new Error(`${label} did not print valid JSON:\n${truncate(raw)}`);
  }
}

function findPackageRoot(dir, depth = 0) {
  if (existsSync(join(dir, "package.json"))) return dir;
  if (depth >= 3) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "node_modules") continue;
    const found = findPackageRoot(join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return null;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: COMMAND_TIMEOUT_MS,
    windowsHide: true,
    ...options,
  });
  if (result.error) {
    if (result.error.code === "ENOENT") {
      throw new Error(`Could not run ${command}: not found on PATH`);
    }
    if (result.error.code === "ETIMEDOUT") {
      throw new Error(`${command} ${args.join(" ")} timed out after ${COMMAND_TIMEOUT_MS} ms`);
    }
    throw new Error(`Could not run ${command} ${args.join(" ")}: ${result.error.message}`);
  }
  if (result.signal) {
    throw new Error(`${command} ${args.join(" ")} was killed by ${result.signal}`);
  }
  return result;
}

function runOmp(args, { cwd, env }) {
  const fullArgs = ["--profile", PROFILE, ...args];
  const result = run("omp", fullArgs, { cwd, env });
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr]
      .filter((part) => part?.trim())
      .join("\n")
      .trim();
    throw new Error(
      `omp ${fullArgs.join(" ")} failed with exit ${result.status}` + (details ? `:\n${truncate(details)}` : ""),
    );
  }
  return result;
}

function runOmpJson(args, options) {
  const result = runOmp(args, options);
  return parseJsonOutput(result.stdout, `omp ${args.join(" ")}`);
}

function isolatedEnv(home) {
  const env = { ...process.env };
  // An inherited profile or agent directory would escape the temporary HOME.
  delete env.OMP_PROFILE;
  delete env.PI_CODING_AGENT_DIR;
  return Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    CLICOLOR: "0",
    CI: env.CI ?? "1",
    DO_NOT_TRACK: "1",
  });
}

function findListedPluginGroup(list, name, catalogName) {
  const id = `${name}@${catalogName}`;
  const groups = [
    ...(Array.isArray(list?.marketplace) ? list.marketplace : []),
    ...(Array.isArray(list?.npm) ? list.npm : []),
  ];
  return groups.find(
    (group) => group && typeof group === "object" && (group.id === id || group.id === name || group.name === name),
  );
}

function findInstalledEntry(group, expectedVersion) {
  if (!group || typeof group !== "object") return null;
  if (Array.isArray(group.entries)) {
    return group.entries.find((entry) => entry && entry.version === expectedVersion) ?? group.entries[0] ?? null;
  }
  return typeof group.version === "string" ? group : null;
}

function main() {
  const tgzArg = process.argv[2];
  if (tgzArg === "-h" || tgzArg === "--help") {
    usage();
    return;
  }
  if (!tgzArg || process.argv.length > 3) {
    usage(process.stderr);
    process.exitCode = 2;
    return;
  }

  const tgzPath = resolve(tgzArg);
  if (!existsSync(tgzPath) || !statSync(tgzPath).isFile()) {
    console.error(`error: tarball not found: ${tgzArg}`);
    process.exitCode = 2;
    return;
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "omp-marketplace-smoke-"));
  const home = join(tempRoot, "home");
  mkdirSync(home, { recursive: true });
  const env = isolatedEnv(home);
  const keep = process.env.SMOKE_KEEP === "1";
  let result = null;
  let cleanupFailed = false;

  try {
    console.log(`[smoke] temporary home: ${home}`);

    const version = run("omp", ["--version"], { cwd: tempRoot, env });
    const versionLine = (version.stdout || version.stderr).trim().split(/\r?\n/)[0] || "unknown version";
    console.log(`[smoke] omp: ${versionLine}`);

    console.log(`[smoke] extracting ${tgzPath}`);
    const extractDir = join(tempRoot, "extract");
    mkdirSync(extractDir, { recursive: true });
    const tar = run("tar", ["-xzf", tgzPath, "-C", extractDir], { env });
    if (tar.status !== 0) {
      const details = [tar.stdout, tar.stderr]
        .filter((part) => part?.trim())
        .join("\n")
        .trim();
      throw new Error(`tar failed with exit ${tar.status}${details ? `:\n${truncate(details)}` : ""}`);
    }

    const packageRoot = findPackageRoot(extractDir);
    assert(packageRoot, "the tarball did not contain a package.json");
    const pkg = readJson(join(packageRoot, "package.json"), "package.json");
    const pluginName = typeof pkg.name === "string" ? pkg.name.trim() : "";
    const expectedVersion = typeof pkg.version === "string" ? pkg.version.trim() : "";
    assert(pluginName, "package.json has no name");
    assert(expectedVersion, "package.json has no version");
    console.log(`[smoke] package: ${pluginName}@${expectedVersion}`);

    const catalogPath = join(packageRoot, ".omp-plugin", "marketplace.json");
    assert(existsSync(catalogPath), "the tarball is missing .omp-plugin/marketplace.json");
    const catalog = readJson(catalogPath, ".omp-plugin/marketplace.json");
    const catalogName = typeof catalog.name === "string" ? catalog.name.trim() : "";
    assert(catalogName, "the marketplace manifest has no name");
    const catalogPlugins = Array.isArray(catalog.plugins) ? catalog.plugins : [];
    const catalogEntry = catalogPlugins.find((entry) => entry && entry.name === pluginName);
    assert(catalogEntry, `marketplace ${catalogName} does not list ${pluginName}`);
    console.log(`[smoke] catalog: ${catalogName}`);

    // Keep every command in the extracted package directory: the catalog uses
    // a relative source ("./"), and omp resolves it from the current directory.
    const cwd = packageRoot;
    const pluginId = `${pluginName}@${catalogName}`;

    console.log(`[smoke] registering local marketplace`);
    runOmp(["plugin", "marketplace", "add", "./"], { cwd, env });
    const marketplaces = runOmp(["plugin", "marketplace", "list"], { cwd, env });
    assertIncludes(`${marketplaces.stdout}\n${marketplaces.stderr}`, catalogName, "plugin marketplace list");

    console.log(`[smoke] discovering ${pluginName} from ${catalogName}`);
    const discover = runOmp(["plugin", "discover", catalogName], { cwd, env });
    assertIncludes(`${discover.stdout}\n${discover.stderr}`, pluginName, "plugin discover");

    console.log(`[smoke] installing ${pluginId}`);
    runOmp(["plugin", "install", pluginId], { cwd, env });

    console.log("[smoke] verifying the listed version");
    const list = runOmpJson(["plugin", "list", "--json"], { cwd, env });
    const group = findListedPluginGroup(list, pluginName, catalogName);
    assert(group, `plugin list does not list ${pluginId}`);
    const entry = findInstalledEntry(group, expectedVersion);
    assert(entry, `plugin list has no installed entry for ${pluginId}`);
    assert(
      entry.version === expectedVersion,
      `plugin list reports ${pluginId} ${JSON.stringify(entry.version)}, expected ${JSON.stringify(expectedVersion)}`,
    );

    if (entry.installPath) {
      const installedPackagePath = resolve(cwd, entry.installPath, "package.json");
      assert(existsSync(installedPackagePath), `installed package.json not found at ${installedPackagePath}`);
      const installedPackage = readJson(installedPackagePath, "installed package.json");
      assert(
        installedPackage.name === pluginName && installedPackage.version === expectedVersion,
        `installed package is ${installedPackage.name}@${installedPackage.version}, expected ${pluginName}@${expectedVersion}`,
      );
    }
    console.log(`[smoke] installed version: ${entry.version}`);

    console.log(`[smoke] setting and reading native plugin config (${CONFIG_KEY}=${CONFIG_VALUE})`);
    runOmp(["plugin", "config", "set", pluginName, CONFIG_KEY, CONFIG_VALUE], { cwd, env });
    const config = runOmpJson(["plugin", "config", "list", pluginName, "--json"], { cwd, env });
    const actualConfig = config?.settings?.[CONFIG_KEY];
    assert(
      actualConfig === CONFIG_VALUE,
      `plugin config ${CONFIG_KEY} is ${JSON.stringify(actualConfig)}, expected ${JSON.stringify(CONFIG_VALUE)}`,
    );

    console.log(`[smoke] uninstalling ${pluginId}`);
    runOmp(["plugin", "uninstall", pluginId], { cwd, env });
    const afterUninstall = runOmpJson(["plugin", "list", "--json"], { cwd, env });
    assert(
      !findListedPluginGroup(afterUninstall, pluginName, catalogName),
      `${pluginId} is still listed after uninstall`,
    );

    console.log(`[smoke] removing marketplace ${catalogName}`);
    runOmp(["plugin", "marketplace", "remove", catalogName], { cwd, env });
    const afterRemove = runOmp(["plugin", "marketplace", "list"], { cwd, env });
    assert(
      !`${afterRemove.stdout}\n${afterRemove.stderr}`.includes(catalogName),
      `marketplace ${catalogName} is still listed after removal`,
    );

    result = { pluginName, expectedVersion, catalogName };
  } catch (error) {
    console.error(`\n[smoke] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    if (keep) {
      console.log(`[smoke] kept temporary directory: ${tempRoot}`);
    } else {
      try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (error) {
        cleanupFailed = true;
        console.error(`[smoke] cleanup failed for ${tempRoot}: ${error.message}`);
        process.exitCode = 1;
      }
    }
  }

  if (result && !cleanupFailed) {
    console.log(`\n[smoke] PASS ${result.pluginName}@${result.expectedVersion} via ${result.catalogName}`);
  }
}

main();
