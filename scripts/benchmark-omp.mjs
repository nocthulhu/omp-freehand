#!/usr/bin/env node
// External Stock-vs-Freehand A/B runner for OMP. Offline by default.
// Timed matrix runs use only OMP's native `-p --mode json`. Freehand setup uses OMP's own `plugin`
// subcommands scoped with --profile. Nothing spawns without --execute, and a model is called
// only for the model named on the command line. `--probe` writes a native loopback models.yml,
// then reads OMP's RPC slash-command catalog: real OMP startup and extension activation with no
// provider account, no credential and no model call.
// Tests inject `runProcess` / `runRpcProbe`: they never start OMP, use the network or read the real ~/.omp.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { closeSync, createReadStream, openSync, realpathSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha256Hex } from "./lib.mjs";

export const SCHEMA = "omp-freehand-benchmark/v1";

export const PROBE_PROVIDER = "smoke";
export const PROBE_MODEL_ID = "offline-check";
export const PROBE_MODEL = `${PROBE_PROVIDER}/${PROBE_MODEL_ID}`;
export const PROBE_BASE_URL = "http://127.0.0.1:1/v1";
export const PROBE_MODELS_YML = `providers:
  ${PROBE_PROVIDER}:
    baseUrl: ${PROBE_BASE_URL}
    api: openai-completions
    apiKey: unused
    models:
      - id: ${PROBE_MODEL_ID}
        name: ${PROBE_MODEL_ID}
`;
export const VARIANTS = Object.freeze(["stock", "freehand"]);
export const FIXTURE_IDS = Object.freeze(["short", "long"]);
export const EFFORTS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]);
export const CEILINGS = Object.freeze({
  maxTimeSec: 1800,
  maxCostUsdPerRun: 2,
  maxRuns: 24,
  maxTotalCostUsd: 25,
  maxRepeats: 8,
});
export const DEFAULT_REPEATS = 3;
const PLUGIN = "omp-freehand";
const FREEHAND_COMMAND = "freehand";
const PROFILE = "omp-bench";
const NO_MCP_SERVER = "bench-none";
const RUN_TOKEN = "{{RUN}}/";
const ROOT_PREFIX = "omp-freehand-bench-";
const FORBIDDEN_PRESETS = Object.freeze(["inherit", "stock", "off"]);
const HARD_KILL_MARGIN_SEC = 60;
const KILL_GRACE_MS = 30000;
const SETUP_TIMEOUT_MS = 120000;
const VERIFY_TIMEOUT_MS = 120000;
const VERSION_TIMEOUT_MS = 60000;
const PROBE_MAX_TIME_SEC = 30;
const HELPERS_PER_MODULE = 60;
const STDERR_TAIL_CHARS = 1200;
const TAIL_READ_BYTES = 65536;
const OVERLAY_YAML = "memory:\n  backend: off\n";
const USER_CONFIG_FILES = Object.freeze(["agent/config.yml", "plugins/omp-plugins.lock.json"]);
const BASE_ENV_NAMES = Object.freeze([
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "windir",
  "ComSpec",
  "SystemDrive",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
]);
const PASS_ENV_FORBIDDEN =
  /^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|NODE_OPTIONS|OMP_SKIP_SETUP|OMP_PROFILE|PI_PROFILE|PI_CODING_AGENT_DIR|OMP_BASH_SESSION|TERM_PROGRAM|XDG_[A-Z_]+|TERN_[A-Z_]+|PI_SESSION_[A-Z_]+|PI_TOUCH_[A-Z_]+)$/i;
const DEFAULT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KNOWN_EVENT_TYPES = new Set([
  "session",
  "agent_start",
  "agent_end",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "tool_stream_update",
  "auto_compaction_start",
  "auto_compaction_end",
  "prompt_result",
  "session_settled",
]);
const KNOWN_USAGE_FIELDS = new Set([
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "totalTokens",
  "contextTokens",
  "premiumRequests",
  "reasoningTokens",
  "cost",
  "tokensMissing",
  "aiuMissing",
  "credits",
  "cttl",
  "server",
  "aiu",
  "orchestration",
]);
const KNOWN_COST_FIELDS = new Set(["input", "output", "cacheRead", "cacheWrite", "total"]);
const BOOLEAN_FLAGS = new Map([
  ["--help", "help"],
  ["-h", "help"],
  ["--execute", "execute"],
  ["--probe", "probe"],
  ["--keep-runs", "keepRuns"],
  ["--fail-fast", "failFast"],
]);
const VALUE_FLAGS = new Map([
  ["--model", "model"],
  ["--effort", "effort"],
  ["--max-time", "maxTime"],
  ["--max-cost", "maxCost"],
  ["--repeats", "repeats"],
  ["--fixtures", "fixtures"],
  ["--freehand-preset", "freehandPreset"],
  ["--freehand-repo", "freehandRepo"],
  ["--omp", "ompCommand"],
  ["--models-config", "modelsConfig"],
  ["--run-root", "runRoot"],
  ["--out", "out"],
]);
const CAVEATS = Object.freeze([
  "Usage and cost come only from OMP JSON events. A value OMP did not report is null (unknown), never zero.",
  "A run with partial usage is incomplete, and its per-field totals are null in aggregates.",
  "Small n, one model and one effort: indicative only, not a superiority claim.",
  "Fixture preflight and --probe make no model call. Only --execute with an explicit model calls a model.",
]);

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
const samePath = (a, b, platform = process.platform) =>
  platform === "win32" || platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b;

export function isSameOrInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const SECRET_PATTERNS = [
  [/\bsk-[A-Za-z0-9_-]{12,}/g, "[redacted-key]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted-key]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted-key]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted-key]"],
  [/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, "Bearer [redacted]"],
  [
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization|cookie)["']?\s*[:=]\s*["']?)[^\s"',;}&]+/gi,
    "$1[redacted]",
  ],
  [/([?&](?:key|token|api_key|apikey|access_token|sig|signature)=)[^&\s"']+/gi, "$1[redacted]"],
];

export function redact(text, { secrets = [], paths = [] } = {}) {
  let out = String(text ?? "");
  for (const [name, value] of secrets) {
    if (typeof value === "string" && value.length >= 12) out = out.split(value).join(`[redacted:${name}]`);
  }
  for (const [from, to] of paths) {
    if (typeof from !== "string" || from === "") continue;
    out = out.split(from).join(to).split(from.replace(/\\/g, "/")).join(to).split(from.replace(/\//g, "\\")).join(to);
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function secretEnvPairs(sourceEnv) {
  return Object.entries(sourceEnv).filter(
    ([name, value]) =>
      /KEY|TOKEN|SECRET|PASS|CRED|AUTH|COOKIE|SESSION/i.test(name) && typeof value === "string" && value.length >= 12,
  );
}

export function parseDurationSec(text) {
  const match = /^([1-9]\d*)([smh]?)$/.exec(
    String(text ?? "")
      .trim()
      .toLowerCase(),
  );
  if (!match)
    throw new UsageError(
      `--max-time must be whole seconds or a duration such as 600, 10m or 1h; got ${JSON.stringify(String(text))}`,
    );
  const seconds = Number(match[1]) * { "": 1, s: 1, m: 60, h: 3600 }[match[2]];
  if (seconds > CEILINGS.maxTimeSec)
    throw new UsageError(`--max-time ${String(text)} exceeds the ${CEILINGS.maxTimeSec}s (30m) ceiling`);
  return seconds;
}

export function parseMaxCostUsd(text) {
  const raw = String(text ?? "").trim();
  if (!/^(?:\d+|\d*\.\d{1,4})$/.test(raw))
    throw new UsageError(`--max-cost must be a USD amount such as 0.50; got ${JSON.stringify(raw)}`);
  const usd = Number(raw);
  if (!(usd > 0)) throw new UsageError("--max-cost must be above 0");
  if (usd > CEILINGS.maxCostUsdPerRun)
    throw new UsageError(`--max-cost ${raw} exceeds the ${CEILINGS.maxCostUsdPerRun} USD per-run ceiling`);
  return usd;
}

function parseRepeats(text) {
  const raw = String(text ?? "").trim();
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 1 && n <= CEILINGS.maxRepeats))
    throw new UsageError(
      `--repeats must be a whole number from 1 to ${CEILINGS.maxRepeats}; got ${JSON.stringify(raw)}`,
    );
  return n;
}

function parseFixtures(text) {
  const names = [
    ...new Set(
      String(text ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (names.length === 0) throw new UsageError(`--fixtures needs one or more of ${FIXTURE_IDS.join(", ")}`);
  for (const name of names)
    if (!FIXTURE_IDS.includes(name))
      throw new UsageError(`--fixtures accepts ${FIXTURE_IDS.join(", ")}; got ${JSON.stringify(name)}`);
  return names;
}

function parseEffort(text) {
  if (!EFFORTS.includes(text))
    throw new UsageError(`--effort must be one of ${EFFORTS.join(", ")}; got ${JSON.stringify(text)}`);
  return text;
}

function parseModel(text) {
  const value = String(text ?? "");
  if (value === "" || /\s/.test(value) || value.startsWith("-") || value.length > 200)
    throw new UsageError(`--model must be one OMP model id such as provider/model-id; got ${JSON.stringify(value)}`);
  return value;
}

export function checkPassEnvName(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))
    return `--pass-env ${JSON.stringify(name)} is not a valid variable name`;
  if (PASS_ENV_FORBIDDEN.test(name)) return `--pass-env ${name} would override benchmark isolation and is refused`;
  return null;
}

export function checkOmpCommand(command, platform = process.platform) {
  if (typeof command !== "string" || command.trim() === "" || /[\r\n\0]/.test(command))
    return "--omp must be an executable path or name";
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(command))
    return "--omp points at a Windows .cmd/.bat shim, which is refused; pass the native omp.exe path";
  return null;
}

export function parseCli(argv) {
  const raw = { passEnv: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = eq > 0 ? token.slice(0, eq) : token;
    const inline = eq > 0 ? token.slice(eq + 1) : undefined;
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) throw new UsageError(`${name} takes no value`);
      raw[BOOLEAN_FLAGS.get(name)] = true;
    } else if (name === "--pass-env") {
      const value = inline ?? argv[++i];
      const names =
        value === undefined || value.startsWith("--")
          ? []
          : value
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
      if (names.length === 0) throw new UsageError("--pass-env needs a variable name");
      raw.passEnv.push(...names);
    } else if (VALUE_FLAGS.has(name)) {
      const key = VALUE_FLAGS.get(name);
      const value = inline ?? argv[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
      if (raw[key] !== undefined) throw new UsageError(`${name} may be given only once`);
      raw[key] = value;
    } else {
      throw new UsageError(`unknown argument ${JSON.stringify(token)}`);
    }
  }
  return raw;
}

// The active built-in presets come from the repository under test, imported the same way the
// tests import it, so the list can never drift from the plugin being measured.
async function readFreehandManifest(repoRoot) {
  let json;
  try {
    json = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8"));
  } catch (error) {
    throw new UsageError(`--freehand-repo ${repoRoot} has no readable package.json (${error.code ?? "parse error"})`);
  }
  if (json?.name !== "omp-freehand" || json?.omp?.name !== "Freehand") {
    throw new UsageError(
      `--freehand-repo ${repoRoot} is not the Freehand plugin (expected name omp-freehand and omp.name Freehand)`,
    );
  }
  let presets;
  try {
    presets = (await import(pathToFileURL(path.join(repoRoot, "src", "settings.ts")).href)).ACTIVE_PRESET_BASES;
  } catch (error) {
    throw new UsageError(
      `cannot load the preset list from ${repoRoot}/src/settings.ts; run with node --experimental-strip-types (${error?.message ?? error})`,
    );
  }
  if (!Array.isArray(presets)) throw new UsageError(`${repoRoot}/src/settings.ts exports no ACTIVE_PRESET_BASES`);
  return { version: String(json.version ?? ""), presetValues: presets.map(String) };
}
function resolveDeps(deps = {}) {
  return {
    runProcess: deps.runProcess ?? spawnProcess,
    runRpcProbe: deps.runRpcProbe ?? rpcProbeSession,
    now: deps.now ?? (() => new Date()),
    tmpRoot: deps.tmpRoot ?? os.tmpdir(),
    log: deps.log ?? ((line) => process.stderr.write(`${line}\n`)),
    sourceEnv: deps.env ?? process.env,
    platform: deps.platform ?? process.platform,
  };
}

export async function resolveConfig(raw, deps = {}) {
  const env = resolveDeps(deps);
  const realHome = deps.realHome ?? os.homedir();
  const repoRoot = path.resolve(raw.freehandRepo ?? DEFAULT_REPO);
  const manifest = await readFreehandManifest(repoRoot);
  if (raw.freehandPreset === undefined)
    throw new UsageError(
      "--freehand-preset is required: name the active Freehand preset to route the main agent to in the disposable profile",
    );
  const activePresets = manifest.presetValues.filter((name) => !FORBIDDEN_PRESETS.includes(name));
  if (!activePresets.includes(raw.freehandPreset)) {
    throw new UsageError(
      `--freehand-preset must be one of ${activePresets.join(", ")}; stock, off and inherit do not activate Freehand. Got ${JSON.stringify(raw.freehandPreset)}`,
    );
  }
  const passEnv = [...new Set(raw.passEnv)];
  for (const name of passEnv) {
    const problem = checkPassEnvName(name);
    if (problem) throw new UsageError(problem);
  }
  const ompCommand = raw.ompCommand ?? "omp";
  const ompProblem = checkOmpCommand(ompCommand, env.platform);
  if (ompProblem) throw new UsageError(ompProblem);
  const runRootBase = raw.runRoot === undefined ? undefined : path.resolve(raw.runRoot);
  if (
    runRootBase !== undefined &&
    (isSameOrInside(runRootBase, repoRoot) || isSameOrInside(runRootBase, path.join(realHome, ".omp")))
  ) {
    throw new UsageError("--run-root must not be inside the Freehand repository or the real ~/.omp");
  }
  const base = {
    probe: raw.probe === true,
    repoRoot,
    realHome,
    freehandVersion: manifest.version,
    freehandPreset: raw.freehandPreset,
    ompCommand,
    passEnv,
    runRootBase,
    modelsConfig: raw.modelsConfig === undefined ? undefined : path.resolve(raw.modelsConfig),
    out: raw.out === undefined ? undefined : path.resolve(raw.out),
    execute: raw.execute === true,
    keepRuns: raw.keepRuns === true,
    failFast: raw.failFast === true,
  };
  if (base.probe) {
    if (raw.modelsConfig !== undefined)
      throw new UsageError("--models-config is not used by --probe: the probe writes its own loopback-only models.yml");
    return {
      ...base,
      modelsConfig: undefined,
      model: PROBE_MODEL,
      effort: "off",
      maxTimeSec: PROBE_MAX_TIME_SEC,
      maxCostUsd: 0,
      repeats: 1,
      runCount: 0,
      plannedMaxCostUsd: 0,
    };
  }
  if (raw.model === undefined)
    throw new UsageError("--model is required: name the OMP model explicitly, e.g. provider/model-id");
  if (raw.effort === undefined) throw new UsageError(`--effort is required: one of ${EFFORTS.join(", ")}`);
  if (raw.maxTime === undefined)
    throw new UsageError("--max-time is required: per-run ceiling in seconds, or 10m / 1h");
  if (raw.maxCost === undefined) throw new UsageError("--max-cost is required: per-run USD ceiling");
  const model = parseModel(raw.model);
  const effort = parseEffort(raw.effort);
  const maxTimeSec = parseDurationSec(raw.maxTime);
  const maxCostUsd = parseMaxCostUsd(raw.maxCost);
  const repeats = raw.repeats === undefined ? DEFAULT_REPEATS : parseRepeats(raw.repeats);
  const fixtures = raw.fixtures === undefined ? [...FIXTURE_IDS] : parseFixtures(raw.fixtures);
  const runCount = fixtures.length * VARIANTS.length * repeats;
  if (runCount > CEILINGS.maxRuns)
    throw new UsageError(`${runCount} runs exceed the ${CEILINGS.maxRuns}-run ceiling; reduce --repeats or --fixtures`);
  const plannedMaxCostUsd = Math.round(runCount * maxCostUsd * 1e6) / 1e6;
  if (plannedMaxCostUsd > CEILINGS.maxTotalCostUsd) {
    throw new UsageError(
      `worst case ${plannedMaxCostUsd} USD (${runCount} runs x ${maxCostUsd}) exceeds the ${CEILINGS.maxTotalCostUsd} USD total ceiling`,
    );
  }
  return { ...base, model, effort, maxTimeSec, maxCostUsd, repeats, fixtures, runCount, plannedMaxCostUsd };
}

export function buildRunArgs({ variant, model, effort, maxTimeSec, maxCostUsd, prompt }) {
  if (!VARIANTS.includes(variant)) throw new UsageError(`unknown variant ${variant}`);
  return [
    "--profile",
    PROFILE,
    "-p",
    "--mode",
    "json",
    "--model",
    model,
    "--thinking",
    effort,
    "--max-time",
    String(maxTimeSec),
    "--max-cost",
    String(maxCostUsd),
    "--offline",
    "--no-lsp",
    "--no-context-files",
    "--no-rules",
    `--only-mcp=${NO_MCP_SERVER}`,
    "--config",
    `${RUN_TOKEN}overlay.yml`,
    "--session-dir",
    `${RUN_TOKEN}sessions`,
    ...(variant === "stock" ? ["--no-extensions"] : []),
    prompt,
  ];
}

export function buildProbeRpcArgs({ variant }) {
  if (!VARIANTS.includes(variant)) throw new UsageError(`unknown variant ${variant}`);
  return [
    "--profile",
    PROFILE,
    "--mode",
    "rpc",
    "--model",
    PROBE_MODEL,
    "--thinking",
    "off",
    "--max-time",
    String(PROBE_MAX_TIME_SEC),
    "--offline",
    "--no-lsp",
    "--no-context-files",
    "--no-rules",
    `--only-mcp=${NO_MCP_SERVER}`,
    "--config",
    `${RUN_TOKEN}overlay.yml`,
    "--session-dir",
    `${RUN_TOKEN}sessions`,
    ...(variant === "stock" ? ["--no-extensions"] : []),
  ];
}

// The probe's only provider is an OS-local endpoint no process listens on. The dummy key is a
// literal, never an environment credential; the guard refuses a config that could leave the host.
export function probeModelsConfigProblem(text) {
  const source = String(text ?? "");
  const baseUrl = /^\s*baseUrl:\s*(\S+)\s*$/m.exec(source)?.[1];
  if (!baseUrl) return "probe models.yml has no baseUrl";
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return `probe baseUrl is not a URL: ${baseUrl}`;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
    return `probe baseUrl must be an HTTP loopback URL on 127.0.0.1; got ${baseUrl}`;
  if (!/^\s*api:\s*openai-completions\s*$/m.test(source)) return "probe models.yml must use api: openai-completions";
  if (!/^\s*apiKey:\s*unused\s*$/m.test(source)) return "probe models.yml must use the dummy literal apiKey: unused";
  if (!source.includes(`- id: ${PROBE_MODEL_ID}`)) return `probe models.yml must define model id ${PROBE_MODEL_ID}`;
  return null;
}

export function assertProbeModelsConfig(text) {
  const problem = probeModelsConfigProblem(text);
  if (problem) throw new Error(problem);
  return String(text);
}

export async function writeProbeModelsConfig(agentDir) {
  assertProbeModelsConfig(PROBE_MODELS_YML);
  await fs.mkdir(agentDir, { recursive: true });
  const file = path.join(agentDir, "models.yml");
  await fs.writeFile(file, PROBE_MODELS_YML, { encoding: "utf8", mode: 0o600 });
  return { file, sha256: sha256Hex(PROBE_MODELS_YML) };
}

export function buildSetupSteps({ variant, repoRoot, freehandPreset }) {
  if (variant === "stock")
    return [{ name: "stock-plugin-list", args: ["--profile", PROFILE, "plugin", "list", "--json"] }];
  return [
    { name: "freehand-link", args: ["--profile", PROFILE, "plugin", "link", repoRoot] },
    {
      name: "freehand-preset",
      args: ["--profile", PROFILE, "plugin", "config", "set", PLUGIN, "agents", `main=${freehandPreset}`],
    },
    { name: "freehand-plugin-list", args: ["--profile", PROFILE, "plugin", "list", "--json"] },
    { name: "freehand-config-list", args: ["--profile", PROFILE, "plugin", "config", "list", PLUGIN, "--json"] },
  ];
}

export function checkParity(runs) {
  const groups = new Map();
  for (const run of runs) {
    const key = `${run.fixture}#${run.repeat}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  const strip = (argv) => argv.filter((arg) => arg !== "--no-extensions");
  const mismatches = [];
  let pairs = 0;
  for (const [key, group] of groups) {
    const stock = group.find((run) => run.variant === "stock");
    const freehand = group.find((run) => run.variant === "freehand");
    if (group.length !== 2 || !stock || !freehand) {
      mismatches.push(`${key}: expected exactly one stock and one freehand run`);
      continue;
    }
    pairs += 1;
    if (JSON.stringify(strip(stock.argv)) !== JSON.stringify(strip(freehand.argv)))
      mismatches.push(`${key}: argv differs beyond the stock-only --no-extensions flag`);
    if (stock.argv.filter((arg) => arg === "--no-extensions").length !== 1 || freehand.argv.includes("--no-extensions"))
      mismatches.push(`${key}: --no-extensions must appear once in stock and never in freehand`);
    if (stock.promptSha256 !== freehand.promptSha256 || stock.fixtureManifestSha256 !== freehand.fixtureManifestSha256)
      mismatches.push(`${key}: prompt or fixture differs between variants`);
    if (stock.setup.length !== 1 || !freehand.setup.some((step) => step.name === "freehand-preset"))
      mismatches.push(`${key}: freehand must set its preset in the profile; stock must not`);
  }
  return { ok: mismatches.length === 0, pairs, mismatches };
}

export function buildMatrixPlan({
  fixtures,
  repeats,
  model,
  effort,
  maxTimeSec,
  maxCostUsd,
  freehandPreset,
  repoRoot,
}) {
  const runs = [];
  for (let repeat = 1; repeat <= repeats; repeat++) {
    const indexes = fixtures.map((_, index) => index);
    const order = repeat % 2 === 1 ? indexes : [...indexes].reverse();
    for (const fixtureIndex of order) {
      const fixture = fixtures[fixtureIndex];
      const pairOrder = (repeat + fixtureIndex) % 2 === 1 ? ["stock", "freehand"] : ["freehand", "stock"];
      pairOrder.forEach((variant, position) => {
        const sequence = runs.length + 1;
        runs.push({
          id: `${String(sequence).padStart(2, "0")}-${fixture.id}-r${repeat}-${variant}`,
          sequence,
          repeat,
          fixture: fixture.id,
          fixtureIndex,
          variant,
          pairOrder: [...pairOrder],
          position,
          promptSha256: fixture.promptSha256,
          fixtureManifestSha256: fixture.manifestSha256,
          argv: buildRunArgs({ variant, model, effort, maxTimeSec, maxCostUsd, prompt: fixture.prompt }),
          setup: buildSetupSteps({ variant, repoRoot, freehandPreset }),
        });
      });
    }
  }
  return { runs, parity: checkParity(runs) };
}

// Fixtures are pure data: deterministic, no network, no secrets. Each seeds bugs; the verifier is external.
const SHORT_HEADER = [
  "// Turn a title into a URL slug.",
  "// Rules:",
  "//   1. Lowercase the input.",
  '//   2. Every run of characters outside a-z and 0-9 becomes exactly one "-".',
  '//   3. Remove leading and trailing "-".',
  '//   4. A non-string input returns "".',
];
const SHORT_BUGGY_BODY = "  return input.toLowerCase().replace(/[^a-z0-9]/g, '-');";
const SHORT_FIXED_BODY = "  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');";
const SHORT_PROMPT =
  "In the current directory, src/slug.mjs exports slugify, which does not follow the rules in the comment above it. Fix slugify so that it follows every rule in that comment. Change only src/slug.mjs. When finished, reply with one short sentence describing the fix.";
const SHORT_CHECKS = [
  {
    module: "src/slug.mjs",
    export: "slugify",
    cases: [
      { args: ["Hello World"], expect: "hello-world" },
      { args: ["  Hello,   World!! "], expect: "hello-world" },
      { args: ["--a--b--"], expect: "a-b" },
      { args: ["abc123"], expect: "abc123" },
      { args: [42], expect: "" },
      { args: [""], expect: "" },
      { args: ["***"], expect: "" },
      { args: ["A/B_C"], expect: "a-b-c" },
    ],
  },
];

const LONG_MODULES = [
  {
    n: 0,
    rule: "return the unique numbers in ascending order.",
    param: "values",
    buggy: "return [...new Set(values)];",
    fixed: "return [...new Set(values)].sort((a, b) => a - b);",
    cases: [
      { args: [[3, 1, 3, 2]], expect: [1, 2, 3] },
      { args: [[]], expect: [] },
      { args: [[5, 5, 5]], expect: [5] },
    ],
  },
  {
    n: 1,
    rule: "trim the string and collapse every run of spaces into one space.",
    param: "text",
    buggy: "return text.trim();",
    fixed: "return text.trim().replace(/ +/g, ' ');",
    cases: [
      { args: ["  a   b  "], expect: "a b" },
      { args: ["x"], expect: "x" },
      { args: [" "], expect: "" },
    ],
  },
  {
    n: 2,
    rule: "clamp the number into the inclusive range 0 to 100.",
    param: "value",
    buggy: "return Math.min(Math.max(value, 0), 99);",
    fixed: "return Math.min(Math.max(value, 0), 100);",
    cases: [
      { args: [150], expect: 100 },
      { args: [-5], expect: 0 },
      { args: [42], expect: 42 },
      { args: [100], expect: 100 },
    ],
  },
  {
    n: 3,
    rule: "return the own keys of the object sorted ascending.",
    param: "record",
    buggy: "return Object.keys(record).sort().reverse();",
    fixed: "return Object.keys(record).sort();",
    cases: [
      { args: [{ b: 1, a: 2 }], expect: ["a", "b"] },
      { args: [{}], expect: [] },
      { args: [{ z: 0, m: 1, a: 2 }], expect: ["a", "m", "z"] },
    ],
  },
  {
    n: 4,
    rule: "count whitespace-separated words; a blank string has 0 words.",
    param: "text",
    buggy: "return text.split(' ').length;",
    fixed: "const trimmed = text.trim(); return trimmed === '' ? 0 : trimmed.split(/\\s+/).length;",
    cases: [
      { args: ["one two  three"], expect: 3 },
      { args: [""], expect: 0 },
      { args: ["   "], expect: 0 },
      { args: ["solo"], expect: 1 },
    ],
  },
  {
    n: 5,
    rule: "lowercase the text and replace every underscore or space with a hyphen.",
    param: "text",
    buggy: "return text.toLowerCase().replace(/ /g, '-');",
    fixed: "return text.toLowerCase().replace(/[ _]/g, '-');",
    cases: [
      { args: ["Hello_World Now"], expect: "hello-world-now" },
      { args: ["ABC"], expect: "abc" },
      { args: ["a_b"], expect: "a-b" },
    ],
  },
];
const LONG_PROMPT =
  "In the current directory, src/ holds six modules, mod-0.mjs to mod-5.mjs. The header of each module states the rule for its normalize_N export. One or more of these functions does not follow its stated rule. Find every such function and fix it. Keep all exports, file names and helper functions unchanged, and do not add files outside src/. When finished, reply with one short sentence per fixed module.";

function shortModuleSource(fixed) {
  return [
    ...SHORT_HEADER,
    "export function slugify(input) {",
    "  if (typeof input !== 'string') return '';",
    fixed ? SHORT_FIXED_BODY : SHORT_BUGGY_BODY,
    "}",
    "",
  ].join("\n");
}

function longModuleSource(mod, fixed) {
  const lines = [
    `// Module mod-${mod.n}. Stated rule for normalize_${mod.n}: ${mod.rule}`,
    "// The helpers below are deterministic padding with no stated rule.",
  ];
  for (let j = 0; j < HELPERS_PER_MODULE; j++) {
    lines.push(
      "",
      `/** Helper ${mod.n}.${j}: folds numbers into a small checksum. */`,
      `export function helper_${mod.n}_${j}(values) {`,
      `  let total = ${j + 1};`,
      `  for (const v of values) total = (total * ${(j % 7) + 2} + Number(v) + ${mod.n}) % 1000003;`,
      "  return total;",
      "}",
    );
  }
  lines.push(
    "",
    `/** normalize_${mod.n}: ${mod.rule} */`,
    `export function normalize_${mod.n}(${mod.param}) {`,
    `  ${fixed ? mod.fixed : mod.buggy}`,
    "}",
    "",
  );
  return lines.join("\n");
}

const manifestDigest = (digests) =>
  sha256Hex(
    Object.keys(digests)
      .sort()
      .map((rel) => `${digests[rel]}  ${rel}\n`)
      .join(""),
  );

export function buildFixture(id, { fixed = false } = {}) {
  let files;
  let checks;
  let prompt;
  let bugModules;
  if (id === "short") {
    files = { "src/slug.mjs": shortModuleSource(fixed) };
    checks = SHORT_CHECKS;
    prompt = SHORT_PROMPT;
    bugModules = 1;
  } else if (id === "long") {
    files = {};
    for (const mod of LONG_MODULES) files[`src/mod-${mod.n}.mjs`] = longModuleSource(mod, fixed);
    checks = LONG_MODULES.map((mod) => ({
      module: `src/mod-${mod.n}.mjs`,
      export: `normalize_${mod.n}`,
      cases: mod.cases,
    }));
    prompt = LONG_PROMPT;
    bugModules = LONG_MODULES.length;
  } else {
    throw new UsageError(`unknown fixture ${JSON.stringify(id)}`);
  }
  const sorted = Object.keys(files).sort();
  const digests = {};
  let bytes = 0;
  for (const rel of sorted) {
    digests[rel] = sha256Hex(files[rel]);
    bytes += Buffer.byteLength(files[rel]);
  }
  return {
    id,
    fixed,
    files: Object.fromEntries(sorted.map((rel) => [rel, files[rel]])),
    checks,
    prompt,
    promptSha256: sha256Hex(prompt),
    bugModules,
    fileCount: sorted.length,
    bytes,
    manifestSha256: manifestDigest(digests),
  };
}

export async function materializeFixture(fixture, dir) {
  for (const [rel, content] of Object.entries(fixture.files)) {
    const target = path.join(dir, ...rel.split("/"));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  }
  return dir;
}

const VERIFIER_LINES = [
  "import path from 'node:path';",
  "import { pathToFileURL } from 'node:url';",
  "const workspace = path.resolve(process.argv[2] ?? '.');",
  "const checks = __CHECKS__;",
  "const failures = [];",
  "let checksFailed = 0;",
  "let casesTotal = 0;",
  "let casesFailed = 0;",
  "for (const check of checks) {",
  "  let failed = false;",
  "  let mod;",
  "  try {",
  "    const file = path.resolve(workspace, check.module);",
  "    const rel = path.relative(workspace, file);",
  "    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('module is outside the workspace');",
  "    mod = await import(pathToFileURL(file).href);",
  "  } catch (error) {",
  "    failed = true;",
  "    failures.push(`${check.module}: import failed: ${String(error && error.message).slice(0, 120)}`);",
  "  }",
  "  const fn = mod ? mod[check.export] : undefined;",
  "  if (mod && typeof fn !== 'function') {",
  "    failed = true;",
  "    failures.push(`${check.module}: ${check.export} is not a function`);",
  "  }",
  "  if (typeof fn === 'function') {",
  "    for (const testCase of check.cases) {",
  "      casesTotal += 1;",
  "      let actual;",
  "      try {",
  "        actual = await fn(...testCase.args);",
  "      } catch (error) {",
  "        actual = { threw: String(error && error.message).slice(0, 80) };",
  "      }",
  "      if (JSON.stringify(actual) !== JSON.stringify(testCase.expect)) {",
  "        casesFailed += 1;",
  "        failed = true;",
  "        if (failures.length < 5) failures.push(`${check.module} ${check.export}(${JSON.stringify(testCase.args).slice(0, 60)}) expected ${JSON.stringify(testCase.expect)} got ${JSON.stringify(actual)}`);",
  "      }",
  "    }",
  "  }",
  "  if (failed) checksFailed += 1;",
  "}",
  "const passed = checksFailed === 0;",
  'process.stdout.write(JSON.stringify({ passed, checksTotal: checks.length, checksFailed, casesTotal, casesFailed, failures }) + "\\n");',
  "process.exitCode = passed ? 0 : 1;",
];

// The verifier is generated outside the workspace, only after OMP has exited, so the agent never sees it.
export function buildVerifierSource(checks) {
  return `${VERIFIER_LINES.map((line) => (line === "const checks = __CHECKS__;" ? `const checks = ${JSON.stringify(checks)};` : line)).join("\n")}\n`;
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const round = (value) => Math.round(value * 1e8) / 1e8;

function parseJsonObjectLoose(text) {
  const whole = String(text ?? "").trim();
  try {
    const value = JSON.parse(whole);
    return isPlainObject(value) ? value : null;
  } catch {
    // Not one JSON document: look for the last line that is a JSON object.
  }
  const lines = whole
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const value = JSON.parse(lines[i]);
      if (isPlainObject(value)) return value;
    } catch {
      // keep looking
    }
  }
  return null;
}

export function interpretVerification({
  exitCode = null,
  timedOut = false,
  spawnError = null,
  stdoutText = "",
  redaction = {},
}) {
  const parsed = parseJsonObjectLoose(stdoutText);
  const count = (key) => (isFiniteNumber(parsed?.[key]) ? parsed[key] : null);
  return {
    attempted: true,
    passed: !timedOut && !spawnError && exitCode === 0 && parsed?.passed === true,
    exitCode,
    timedOut: timedOut === true,
    spawnError,
    outputValid: parsed !== null,
    checksTotal: count("checksTotal"),
    checksFailed: count("checksFailed"),
    casesTotal: count("casesTotal"),
    casesFailed: count("casesFailed"),
    failures: Array.isArray(parsed?.failures)
      ? parsed.failures.slice(0, 5).map((item) => redact(String(item), redaction))
      : [],
  };
}

function keepLastById(messages) {
  const lastIndex = new Map();
  messages.forEach((message, index) => {
    if (typeof message.id === "string" && message.id !== "") lastIndex.set(message.id, index);
  });
  return messages.filter(
    (message, index) => typeof message.id !== "string" || message.id === "" || lastIndex.get(message.id) === index,
  );
}

// Streaming reducer over OMP `--mode json` lines. Unknown events and fields are recorded, never fatal.
export function createEventReducer() {
  let lines = 0;
  let events = 0;
  let invalidLines = 0;
  let costCapSignal = false;
  const eventTypes = new Map();
  const unknownEventTypes = new Set();
  const unknownUsageFields = new Set();
  const messageEnds = [];
  let agentEndAssistant = null;
  return {
    push(line) {
      const text = String(line).trim();
      if (text === "") return;
      lines += 1;
      if (text.includes("Cost cap reached") || text.includes("cost_cap")) costCapSignal = true;
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        invalidLines += 1;
        return;
      }
      if (!isPlainObject(event) || typeof event.type !== "string") {
        invalidLines += 1;
        return;
      }
      events += 1;
      eventTypes.set(event.type, (eventTypes.get(event.type) ?? 0) + 1);
      if (!KNOWN_EVENT_TYPES.has(event.type)) unknownEventTypes.add(event.type);
      if (event.type === "message_end" && isPlainObject(event.message) && event.message.role === "assistant")
        messageEnds.push(event.message);
      if (event.type === "agent_end" && Array.isArray(event.messages)) {
        agentEndAssistant = event.messages.filter((message) => isPlainObject(message) && message.role === "assistant");
      }
    },
    finish() {
      const source =
        messageEnds.length > 0 ? "message_end" : (agentEndAssistant?.length ?? 0) > 0 ? "agent_end" : "none";
      const list = keepLastById(
        source === "message_end" ? messageEnds : source === "agent_end" ? agentEndAssistant : [],
      );
      const sums = { input: null, output: null, cacheRead: null, cacheWrite: null, totalTokens: null };
      let withUsage = 0;
      let costCount = 0;
      let costSum = 0;
      let lastContext = null;
      let peakContext = null;
      for (const message of list) {
        const usage = message.usage;
        if (!isPlainObject(usage)) continue;
        withUsage += 1;
        for (const key of Object.keys(usage)) if (!KNOWN_USAGE_FIELDS.has(key)) unknownUsageFields.add(key);
        if (isPlainObject(usage.cost))
          for (const key of Object.keys(usage.cost))
            if (!KNOWN_COST_FIELDS.has(key)) unknownUsageFields.add(`cost.${key}`);
        for (const key of Object.keys(sums)) if (isFiniteNumber(usage[key])) sums[key] = (sums[key] ?? 0) + usage[key];
        if (isPlainObject(usage.cost) && isFiniteNumber(usage.cost.total)) {
          costCount += 1;
          costSum += usage.cost.total;
        }
        const context = isFiniteNumber(usage.contextTokens)
          ? usage.contextTokens
          : isFiniteNumber(usage.input) && isFiniteNumber(usage.cacheRead) && isFiniteNumber(usage.cacheWrite)
            ? usage.input + usage.cacheRead + usage.cacheWrite
            : null;
        lastContext = context;
        if (context !== null) peakContext = peakContext === null ? context : Math.max(peakContext, context);
      }
      const complete = list.length > 0 && withUsage === list.length;
      const tokens = {};
      for (const key of Object.keys(sums)) tokens[key] = complete ? sums[key] : null;
      return {
        source,
        complete,
        tokens,
        costUsd: complete && costCount === list.length ? round(costSum) : null,
        contextTokens: lastContext,
        peakContextTokens: peakContext,
        coverage: {
          lines,
          events,
          invalidLines,
          assistantMessages: list.length,
          usageMessages: withUsage,
          usageCoverage: list.length > 0 ? withUsage / list.length : null,
        },
        eventTypes: Object.fromEntries([...eventTypes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
        unknownEventTypes: [...unknownEventTypes].sort(),
        unknownUsageFields: [...unknownUsageFields].sort(),
        costCapSignal,
      };
    },
  };
}

export function summarizeOmpEvents(lines) {
  const reducer = createEventReducer();
  for (const line of lines) reducer.push(line);
  return reducer.finish();
}

async function fileExists(file) {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

export async function summarizeEventFile(file) {
  const reducer = createEventReducer();
  if (!(await fileExists(file))) return reducer.finish();
  const reader = readline.createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of reader) reducer.push(line);
  return reducer.finish();
}

const errorCode = (error) => String(error?.code ?? error?.message ?? "spawn-error");

function closeFd(fd) {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // already closed
  }
}

function killProcessTree(child, platform) {
  if (!child || child.pid === undefined) return;
  try {
    if (platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on(
        "error",
        () => child.kill(),
      );
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
}

// The process seam. Tests inject a fake with the same signature; nothing else spawns processes.
// stdout and stderr go straight to files (no buffering in memory). Resolves; never rejects.
export function spawnProcess({
  command,
  args,
  cwd,
  env,
  timeoutMs,
  graceMs = KILL_GRACE_MS,
  stdoutPath,
  stderrPath,
  platform = process.platform,
}) {
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    let timedOut = false;
    let timer;
    let backstop;
    const finish = (exitCode, signal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(backstop);
      resolve({ exitCode, signal, timedOut, spawnError, durationMs: Math.round(performance.now() - started) });
    };
    let outFd;
    let errFd;
    let child;
    try {
      outFd = openSync(stdoutPath, "w");
      errFd = openSync(stderrPath, "w");
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: platform !== "win32",
        stdio: ["ignore", outFd, errFd],
      });
    } catch (error) {
      closeFd(outFd);
      closeFd(errFd);
      finish(null, null, errorCode(error));
      return;
    }
    closeFd(outFd);
    closeFd(errFd);
    child.once("error", (error) => finish(null, null, errorCode(error)));
    child.once("close", (code, signal) => finish(code, signal, null));
    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, platform);
      backstop = setTimeout(() => finish(null, null, null), graceMs);
    }, timeoutMs);
  });
}

// Minimal RPC client for the probe. OMP's RPC mode is the control path whose startup catalog
// proves the extension actually loaded; a closed stdin is the documented shutdown.
export function rpcProbeSession({
  command,
  args,
  cwd,
  env,
  timeoutMs,
  graceMs = KILL_GRACE_MS,
  stdoutPath,
  stderrPath,
  platform = process.platform,
  requestId = "probe-commands",
}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const stateId = `${requestId}-state`;
    let settled = false;
    let timedOut = false;
    let child;
    let outFd;
    let errFd;
    let timer;
    let backstop;
    let reader;
    let exitInfo = null;
    let readerClosed = false;
    let readyFrame = null;
    let commandResponse = null;
    let stateResponse = null;
    let commands = [];
    const notices = [];
    let modelCallObserved = false;
    let lines = 0;
    let events = 0;
    let invalidLines = 0;
    const eventTypes = new Map();
    const finish = (spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(backstop);
      try {
        reader?.close();
      } catch {
        /* already closed */
      }
      try {
        child?.stdout?.destroy();
      } catch {
        /* already closed */
      }
      try {
        child?.stdin?.destroy();
      } catch {
        /* already closed */
      }
      if (outFd !== undefined) closeFd(outFd);
      closeFd(errFd);
      resolve({
        exitCode: exitInfo?.code ?? null,
        signal: exitInfo?.signal ?? null,
        timedOut,
        spawnError,
        durationMs: Math.round(performance.now() - started),
        ready: readyFrame !== null,
        protocolVersion: isFiniteNumber(readyFrame?.protocolVersion) ? readyFrame.protocolVersion : null,
        commandResponse:
          commandResponse === null
            ? null
            : {
                command:
                  typeof commandResponse.command === "string" ? commandResponse.command : "get_available_commands",
                success: commandResponse.success === true,
                error: typeof commandResponse.error === "string" ? commandResponse.error : null,
                code: typeof commandResponse.code === "string" ? commandResponse.code : null,
              },
        stateResponse:
          stateResponse === null
            ? null
            : {
                command: "get_state",
                success: stateResponse.success === true,
                error: typeof stateResponse.error === "string" ? stateResponse.error : null,
                code: typeof stateResponse.code === "string" ? stateResponse.code : null,
                model: isPlainObject(stateResponse.data?.model)
                  ? {
                      provider:
                        typeof stateResponse.data.model.provider === "string"
                          ? stateResponse.data.model.provider
                          : null,
                      id: typeof stateResponse.data.model.id === "string" ? stateResponse.data.model.id : null,
                    }
                  : null,
              },
        commands,
        notices,
        modelCallObserved,
        coverage: {
          lines,
          events,
          invalidLines,
          eventTypes: Object.fromEntries([...eventTypes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
        },
      });
    };
    const maybeFinish = () => {
      if (exitInfo !== null && readerClosed) finish();
    };
    try {
      outFd = openSync(stdoutPath, "w");
      errFd = openSync(stderrPath, "w");
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: platform !== "win32",
        stdio: ["pipe", "pipe", errFd],
      });
    } catch (error) {
      finish(errorCode(error));
      return;
    }
    closeFd(errFd);
    errFd = undefined;
    reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let requestSent = false;
    const closeInput = () => {
      try {
        child.stdin.end();
      } catch {
        /* already closed */
      }
    };
    const send = (frame) => {
      try {
        if (!child.stdin.writable) return false;
        child.stdin.write(`${JSON.stringify(frame)}\n`);
        return true;
      } catch {
        return false;
      }
    };
    reader.on("line", (line) => {
      lines += 1;
      try {
        writeSync(outFd, `${line}\n`);
      } catch {
        /* keep parsing */
      }
      const text = String(line).trim();
      if (text === "") return;
      let frame;
      try {
        frame = JSON.parse(text);
      } catch {
        invalidLines += 1;
        return;
      }
      if (!isPlainObject(frame) || typeof frame.type !== "string") {
        invalidLines += 1;
        return;
      }
      events += 1;
      eventTypes.set(frame.type, (eventTypes.get(frame.type) ?? 0) + 1);
      if (frame.type === "ready") {
        readyFrame = frame;
        if (!requestSent) {
          requestSent = true;
          send({ id: requestId, type: "get_available_commands" });
          send({ id: stateId, type: "get_state" });
        }
      } else if (frame.type === "response" && frame.id === requestId) {
        commandResponse = frame;
        if (Array.isArray(frame.data?.commands)) commands = frame.data.commands;
        if (stateResponse !== null) closeInput();
      } else if (frame.type === "response" && frame.id === stateId) {
        stateResponse = frame;
        if (commandResponse !== null) closeInput();
      } else if (frame.type === "available_commands_update" && Array.isArray(frame.commands)) {
        if (commands.length === 0) commands = frame.commands;
      } else if (frame.type === "notice") {
        notices.push({
          level: typeof frame.level === "string" ? frame.level : "info",
          source: typeof frame.source === "string" ? frame.source : "",
          message: String(frame.message ?? "").slice(0, 500),
        });
      } else if (frame.type === "agent_start" || frame.type === "prompt_result") {
        modelCallObserved = true;
      } else if (
        (frame.type === "message_end" || frame.type === "message_update") &&
        frame.message?.role === "assistant"
      ) {
        modelCallObserved = true;
      }
    });
    reader.once("close", () => {
      readerClosed = true;
      maybeFinish();
    });
    child.once("error", (error) => finish(errorCode(error)));
    child.once("close", (code, signal) => {
      exitInfo = { code, signal };
      maybeFinish();
    });
    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, platform);
      backstop = setTimeout(() => finish(), graceMs);
    }, timeoutMs);
  });
}

// Child environment: an allowlist only. OMP_*, PI_*, XDG_*, TERN_* and credentials are never inherited.
export function buildChildEnv({ home, tmp, passEnv = [], source = process.env, platform = process.platform }) {
  const env = {};
  for (const name of [...BASE_ENV_NAMES, ...passEnv]) {
    if (source[name] !== undefined) env[name] = source[name];
  }
  const fixed = { HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, OMP_SKIP_SETUP: "1" };
  if (platform === "win32") {
    fixed.APPDATA = path.join(home, "AppData", "Roaming");
    fixed.LOCALAPPDATA = path.join(home, "AppData", "Local");
  } else {
    fixed.TMPDIR = tmp;
  }
  return Object.assign(env, fixed);
}

export function assertIsolatedHome(home, realHome, platform = process.platform) {
  const candidate = path.resolve(home);
  const real = path.resolve(realHome);
  if (samePath(candidate, real, platform) || isSameOrInside(candidate, path.join(real, ".omp"))) {
    throw new Error("benchmark HOME would reuse the real user configuration");
  }
  return candidate;
}

export function resolveRunArgs(args, runDir) {
  return args.map((arg) =>
    typeof arg === "string" && arg.startsWith(RUN_TOKEN) ? path.join(runDir, arg.slice(RUN_TOKEN.length)) : arg,
  );
}

export async function hashTree(root) {
  const digests = {};
  const walk = async (dir, prefix) => {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(abs, rel);
      else if (entry.isFile()) digests[rel] = sha256Hex(await fs.readFile(abs));
      else digests[rel] = "non-regular";
    }
  };
  await walk(root, "");
  return { digests, manifestSha256: manifestDigest(digests) };
}

export function changedFiles(before, after) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((name) => before[name] !== after[name]).sort();
}

// Read-only guard over the user's applied settings: hashed before and after, never written.
export async function hashUserConfig(realHome) {
  const result = {};
  for (const rel of USER_CONFIG_FILES) {
    const file = path.join(realHome, ".omp", ...rel.split("/"));
    try {
      result[rel] = sha256Hex(await fs.readFile(file));
    } catch (error) {
      result[rel] = error?.code === "ENOENT" ? "absent" : `unreadable:${String(error?.code ?? "error")}`;
    }
  }
  return result;
}

async function readTail(file, bytes = TAIL_READ_BYTES) {
  let handle;
  try {
    handle = await fs.open(file, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readSmallText(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return "";
  }
}

function runPaths(root, id) {
  const runDir = path.join(root, id);
  const home = path.join(runDir, "home");
  const logs = path.join(runDir, "logs");
  const verifierDir = path.join(runDir, "verifier");
  return {
    runDir,
    home,
    agentDir: path.join(home, ".omp", "profiles", PROFILE, "agent"),
    appData: path.join(home, "AppData", "Roaming"),
    localAppData: path.join(home, "AppData", "Local"),
    workspace: path.join(runDir, "workspace"),
    sessions: path.join(runDir, "sessions"),
    tmp: path.join(runDir, "tmp"),
    overlay: path.join(runDir, "overlay.yml"),
    logs,
    stdout: path.join(logs, "omp-stdout.jsonl"),
    stderr: path.join(logs, "omp-stderr.txt"),
    verifierDir,
    verifier: path.join(verifierDir, "verify.mjs"),
    verifierOut: path.join(logs, "verifier-stdout.txt"),
    verifierErr: path.join(logs, "verifier-stderr.txt"),
  };
}

// The prompt is the last argv item; the report stores its digest instead of its text.
function displayArgv(argv, promptSha256) {
  return [...argv.slice(0, -1), `<prompt sha256:${String(promptSha256).slice(0, 12)}>`];
}

// Freehand counts as active only when the profile routes the main agent to the exact requested
// preset; nothing else assigns a preset to an unassigned session.
function evaluateSetup(variant, outputs, preset) {
  if (variant === "stock") {
    const list = parseJsonObjectLoose(outputs["stock-plugin-list"]);
    if (!Array.isArray(list?.npm)) return { ok: false, reason: "stock profile plugin list is unreadable" };
    const entry = list.npm.find((item) => item?.name === PLUGIN);
    if (entry?.enabled === true) return { ok: false, reason: "stock profile lists Freehand as enabled" };
    return { ok: true, activation: { method: "none", freehandListed: entry !== undefined, freehandEnabled: false } };
  }
  const list = parseJsonObjectLoose(outputs["freehand-plugin-list"]);
  const entry = Array.isArray(list?.npm) ? list.npm.find((item) => item?.name === PLUGIN) : undefined;
  if (entry?.enabled !== true) return { ok: false, reason: "Freehand plugin is not enabled in the disposable profile" };
  const config = parseJsonObjectLoose(outputs["freehand-config-list"]);
  const agents = config?.settings?.agents ?? null;
  const effective = typeof agents === "string" && agents.startsWith("main=") ? agents.slice("main=".length) : null;
  if (agents !== `main=${preset}`)
    return {
      ok: false,
      reason: `profile routes Freehand agents ${JSON.stringify(agents)}, not main=${preset}`,
    };
  return {
    ok: true,
    activation: {
      method: "native-profile",
      plugin: PLUGIN,
      pluginVersion: String(entry.version ?? ""),
      enabled: true,
      presetRequested: preset,
      presetEffective: effective,
    },
  };
}

async function runSetup(run, ctx, paths, env) {
  const outputs = {};
  const steps = [];
  for (const step of run.setup) {
    const stdoutPath = path.join(paths.logs, `${step.name}.out`);
    const result = await ctx.deps.runProcess({
      command: ctx.config.ompCommand,
      args: resolveRunArgs(step.args, paths.runDir),
      cwd: paths.workspace,
      env,
      timeoutMs: SETUP_TIMEOUT_MS,
      graceMs: KILL_GRACE_MS,
      stdoutPath,
      stderrPath: path.join(paths.logs, `${step.name}.err`),
    });
    outputs[step.name] = await readSmallText(stdoutPath);
    steps.push({
      name: step.name,
      exitCode: result.exitCode ?? null,
      timedOut: result.timedOut === true,
      spawnError: result.spawnError ?? null,
      durationMs: result.durationMs,
    });
    if (result.exitCode !== 0 || result.timedOut || result.spawnError) {
      return {
        ok: false,
        reason: `${step.name} failed (exit ${result.exitCode ?? "none"}${result.spawnError ? `, ${result.spawnError}` : ""})`,
        steps,
      };
    }
  }
  return { ...evaluateSetup(run.variant, outputs, ctx.config.freehandPreset), steps };
}

async function executeRun(run, ctx) {
  const fixture = ctx.fixtures[run.fixtureIndex];
  const paths = runPaths(ctx.root.dir, run.id);
  const record = {
    id: run.id,
    sequence: run.sequence,
    fixture: run.fixture,
    variant: run.variant,
    repeat: run.repeat,
    pairOrder: run.pairOrder,
    position: run.position,
    argv: displayArgv(run.argv, run.promptSha256),
    status: "error",
    startedAt: ctx.deps.now().toISOString(),
  };
  try {
    for (const dir of [
      paths.workspace,
      paths.logs,
      paths.sessions,
      paths.tmp,
      paths.agentDir,
      paths.appData,
      paths.localAppData,
      paths.verifierDir,
    ]) {
      await fs.mkdir(dir, { recursive: true });
    }
    assertIsolatedHome(paths.home, ctx.config.realHome, ctx.deps.platform);
    await materializeFixture(fixture, paths.workspace);
    const before = await hashTree(paths.workspace);
    if (before.manifestSha256 !== fixture.manifestSha256)
      throw new Error(`pristine workspace for ${run.fixture} does not match its manifest`);
    await fs.writeFile(paths.overlay, OVERLAY_YAML, "utf8");
    if (ctx.config.modelsConfig) await fs.copyFile(ctx.config.modelsConfig, path.join(paths.agentDir, "models.yml"));
    const env = buildChildEnv({
      home: paths.home,
      tmp: paths.tmp,
      passEnv: ctx.config.passEnv,
      source: ctx.deps.sourceEnv,
    });
    const setup = await runSetup(run, ctx, paths, env);
    record.setupSteps = setup.steps;
    record.activation = setup.activation ?? null;
    if (!setup.ok) {
      record.status = "activation-failed";
      record.error = redact(setup.reason, ctx.redaction);
      return record;
    }
    const omp = await ctx.deps.runProcess({
      command: ctx.config.ompCommand,
      args: resolveRunArgs(run.argv, paths.runDir),
      cwd: paths.workspace,
      env,
      timeoutMs: (ctx.config.maxTimeSec + HARD_KILL_MARGIN_SEC) * 1000,
      graceMs: KILL_GRACE_MS,
      stdoutPath: paths.stdout,
      stderrPath: paths.stderr,
    });
    const stderrText = await readTail(paths.stderr, TAIL_READ_BYTES);
    const usage = await summarizeEventFile(paths.stdout);
    const after = await hashTree(paths.workspace);
    let verification = { attempted: false, passed: false };
    if (!omp.spawnError) {
      await fs.writeFile(paths.verifier, buildVerifierSource(fixture.checks), "utf8");
      const check = await ctx.deps.runProcess({
        command: process.execPath,
        args: [paths.verifier, paths.workspace],
        cwd: paths.verifierDir,
        env: buildChildEnv({ home: paths.verifierDir, tmp: paths.verifierDir, source: ctx.deps.sourceEnv }),
        timeoutMs: VERIFY_TIMEOUT_MS,
        graceMs: KILL_GRACE_MS,
        stdoutPath: paths.verifierOut,
        stderrPath: paths.verifierErr,
      });
      verification = interpretVerification({
        exitCode: check.exitCode,
        timedOut: check.timedOut,
        spawnError: check.spawnError,
        stdoutText: await readSmallText(paths.verifierOut),
        redaction: ctx.redaction,
      });
      record.verifyMs = check.durationMs;
    }
    const stopReason = omp.timedOut
      ? "runner-timeout"
      : stderrText.includes("--max-time reached")
        ? "max-time"
        : omp.exitCode === 3 || usage.costCapSignal || stderrText.includes("Cost cap reached")
          ? "cost-cap"
          : null;
    record.ompExit = {
      code: omp.exitCode ?? null,
      signal: omp.signal ?? null,
      timedOut: omp.timedOut === true,
      spawnError: omp.spawnError ?? null,
      durationMs: omp.durationMs,
      ok: omp.exitCode === 0 && !omp.timedOut && !omp.spawnError,
      stopReason,
      stderrTail: redact(stderrText.slice(-STDERR_TAIL_CHARS), ctx.redaction),
    };
    record.usage = usage;
    record.verification = verification;
    record.elapsedMs = omp.durationMs;
    record.workspace = {
      sha256Before: before.manifestSha256,
      sha256After: after.manifestSha256,
      changedFiles: changedFiles(before.digests, after.digests),
    };
    if (omp.spawnError) {
      record.status = "error";
      record.error = redact(`OMP did not start: ${omp.spawnError}`, ctx.redaction);
    } else {
      record.status = verification.passed ? "verified" : "unverified";
    }
    return record;
  } catch (error) {
    record.status = "error";
    record.error = redact(String(error?.message ?? error), ctx.redaction);
    return record;
  } finally {
    record.finishedAt = ctx.deps.now().toISOString();
    if (!ctx.config.keepRuns) await fs.rm(paths.runDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function makeRunRoot(config, env) {
  const base = config.runRootBase ?? env.tmpRoot;
  await fs.mkdir(base, { recursive: true });
  return { dir: await fs.mkdtemp(path.join(base, ROOT_PREFIX)) };
}

function buildContext(config, env, root) {
  return {
    config,
    deps: env,
    root,
    fixtures: [],
    redaction: {
      secrets: secretEnvPairs(env.sourceEnv),
      paths: [
        [config.realHome, "<home>"],
        [root.dir, "<bench-root>"],
      ],
    },
  };
}

async function readOmpVersion(ctx) {
  const dir = path.join(ctx.root.dir, "version");
  await fs.mkdir(dir, { recursive: true });
  const result = await ctx.deps.runProcess({
    command: ctx.config.ompCommand,
    args: ["--version"],
    cwd: dir,
    env: buildChildEnv({ home: dir, tmp: dir, source: ctx.deps.sourceEnv }),
    timeoutMs: VERSION_TIMEOUT_MS,
    graceMs: KILL_GRACE_MS,
    stdoutPath: path.join(dir, "version.out"),
    stderrPath: path.join(dir, "version.err"),
  });
  if (result.spawnError || result.exitCode !== 0)
    throw new Error(`OMP --version failed (${result.spawnError ?? `exit ${result.exitCode}`}); check --omp`);
  const text = await readSmallText(path.join(dir, "version.out"));
  const match = /omp\/(\S+)/.exec(text);
  return match ? match[1] : redact(text.trim().split(/\r?\n/)[0] ?? "", ctx.redaction).slice(0, 80);
}

// Each fixture's external verifier must fail on the seeded pristine copy and pass on the fixed copy.
// Node only: no OMP, no model.
async function preflightFixtures(ctx, fixtures) {
  const results = [];
  for (const fixture of fixtures) {
    const dir = path.join(ctx.root.dir, "preflight", fixture.id);
    const verifier = path.join(dir, "verify.mjs");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(verifier, buildVerifierSource(fixture.checks), "utf8");
    const outcome = {};
    for (const label of ["pristine", "fixed"]) {
      const workspace = path.join(dir, label);
      await materializeFixture(buildFixture(fixture.id, { fixed: label === "fixed" }), workspace);
      const check = await ctx.deps.runProcess({
        command: process.execPath,
        args: [verifier, workspace],
        cwd: dir,
        env: buildChildEnv({ home: dir, tmp: dir, source: ctx.deps.sourceEnv }),
        timeoutMs: VERIFY_TIMEOUT_MS,
        graceMs: KILL_GRACE_MS,
        stdoutPath: path.join(dir, `${label}.out`),
        stderrPath: path.join(dir, `${label}.err`),
      });
      outcome[label] = interpretVerification({
        exitCode: check.exitCode,
        timedOut: check.timedOut,
        spawnError: check.spawnError,
        stdoutText: await readSmallText(path.join(dir, `${label}.out`)),
        redaction: ctx.redaction,
      });
    }
    const ok =
      outcome.pristine.outputValid &&
      !outcome.pristine.passed &&
      outcome.pristine.checksFailed === fixture.bugModules &&
      outcome.fixed.passed === true;
    if (!ok)
      throw new Error(
        `fixture ${fixture.id} preflight failed: pristine failed checks ${outcome.pristine.checksFailed} (expected ${fixture.bugModules}), fixed passed ${outcome.fixed.passed}`,
      );
    results.push({
      id: fixture.id,
      bugModules: fixture.bugModules,
      pristineFailedChecks: outcome.pristine.checksFailed,
      fixedPassed: outcome.fixed.passed === true,
    });
  }
  await fs.rm(path.join(ctx.root.dir, "preflight"), { recursive: true, force: true });
  return results;
}

export async function runBenchmark(config, deps = {}) {
  const env = resolveDeps(deps);
  const started = env.now();
  const root = await makeRunRoot(config, env);
  const ctx = buildContext(config, env, root);
  try {
    const ompVersion = await readOmpVersion(ctx);
    const userConfigBefore = await hashUserConfig(config.realHome);
    ctx.fixtures = config.fixtures.map((id) => buildFixture(id));
    const preflight = await preflightFixtures(ctx, ctx.fixtures);
    const plan = buildMatrixPlan({
      fixtures: ctx.fixtures,
      repeats: config.repeats,
      model: config.model,
      effort: config.effort,
      maxTimeSec: config.maxTimeSec,
      maxCostUsd: config.maxCostUsd,
      freehandPreset: config.freehandPreset,
      repoRoot: config.repoRoot,
    });
    if (!plan.parity.ok) throw new Error(`plan parity failed: ${plan.parity.mismatches.join("; ")}`);
    const records = [];
    for (const run of plan.runs) {
      env.log(`[${run.sequence}/${plan.runs.length}] ${run.id}`);
      const record = await executeRun(run, ctx);
      records.push(record);
      if (
        config.failFast &&
        (record.status === "error" || record.status === "activation-failed" || record.ompExit?.ok === false)
      )
        break;
    }
    const userConfigAfter = await hashUserConfig(config.realHome);
    return buildMatrixReport({
      config,
      ompVersion,
      fixtures: ctx.fixtures,
      preflight,
      plan,
      records,
      started,
      finished: env.now(),
      userConfigBefore,
      userConfigAfter,
      root,
    });
  } finally {
    if (!config.keepRuns) await fs.rm(root.dir, { recursive: true, force: true }).catch(() => {});
  }
}

function probeExtensionEvidence(commands, variant) {
  const list = Array.isArray(commands) ? commands.filter(isPlainObject) : [];
  const freehand = list.find((command) => command.name === FREEHAND_COMMAND);
  const extensionCommands = list.filter((command) => command.source === "extension");
  const observed = freehand?.source === "extension";
  return {
    expected: variant === "freehand",
    observed,
    ok: variant === "freehand" ? observed : !observed,
    command: FREEHAND_COMMAND,
    source: typeof freehand?.source === "string" ? freehand.source : null,
    commandCount: list.length,
    extensionCommandCount: extensionCommands.length,
    extensionCommands: extensionCommands
      .map((command) => String(command.name ?? ""))
      .filter(Boolean)
      .sort(),
  };
}

// Offline verification of real OMP startup and extension activation. Writes a native loopback
// models.yml so the probe model resolves, then reads the RPC slash-command catalog. No provider
// account, credential or model request is involved; an agent turn still fails the probe.
async function probeVariant(variant, ctx) {
  const paths = runPaths(ctx.root.dir, `probe-${variant}`);
  const record = { variant, ok: false, reason: null };
  try {
    for (const dir of [
      paths.workspace,
      paths.logs,
      paths.sessions,
      paths.tmp,
      paths.agentDir,
      paths.appData,
      paths.localAppData,
    ]) {
      await fs.mkdir(dir, { recursive: true });
    }
    assertIsolatedHome(paths.home, ctx.config.realHome, ctx.deps.platform);
    await fs.writeFile(paths.overlay, OVERLAY_YAML, "utf8");
    const env = buildChildEnv({ home: paths.home, tmp: paths.tmp, source: ctx.deps.sourceEnv });
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    env.NO_PROXY = "127.0.0.1,localhost";
    env.no_proxy = env.NO_PROXY;
    const setup = await runSetup(
      {
        variant,
        setup: buildSetupSteps({ variant, repoRoot: ctx.config.repoRoot, freehandPreset: ctx.config.freehandPreset }),
      },
      ctx,
      paths,
      env,
    );
    record.setup = { ok: setup.ok, activation: setup.activation ?? null, steps: setup.steps };
    if (!setup.ok) {
      record.reason = redact(setup.reason, ctx.redaction);
      return record;
    }
    const modelFixture = await writeProbeModelsConfig(paths.agentDir);
    record.modelFixture = {
      native: "models.yml",
      provider: PROBE_PROVIDER,
      model: PROBE_MODEL_ID,
      baseUrl: PROBE_BASE_URL,
      credential: "unused dummy literal",
      sha256: modelFixture.sha256,
    };
    let rpc;
    try {
      rpc = await ctx.deps.runRpcProbe({
        command: ctx.config.ompCommand,
        args: resolveRunArgs(buildProbeRpcArgs({ variant }), paths.runDir),
        cwd: paths.workspace,
        env,
        timeoutMs: (PROBE_MAX_TIME_SEC + HARD_KILL_MARGIN_SEC) * 1000,
        graceMs: KILL_GRACE_MS,
        stdoutPath: paths.stdout,
        stderrPath: paths.stderr,
        platform: ctx.deps.platform,
        requestId: `probe-${variant}-commands`,
      });
    } catch (error) {
      record.reason = redact(`OMP RPC probe failed: ${String(error?.message ?? error)}`, ctx.redaction);
      return record;
    }
    const extension = probeExtensionEvidence(rpc.commands, variant);
    const modelCallObserved = rpc.modelCallObserved === true;
    const response =
      rpc.commandResponse === null || rpc.commandResponse === undefined
        ? null
        : {
            command:
              typeof rpc.commandResponse.command === "string" ? rpc.commandResponse.command : "get_available_commands",
            success: rpc.commandResponse.success === true,
            error:
              typeof rpc.commandResponse.error === "string" ? redact(rpc.commandResponse.error, ctx.redaction) : null,
            code: typeof rpc.commandResponse.code === "string" ? rpc.commandResponse.code : null,
          };
    const state =
      rpc.stateResponse === null || rpc.stateResponse === undefined
        ? null
        : {
            success: rpc.stateResponse.success === true,
            error: typeof rpc.stateResponse.error === "string" ? redact(rpc.stateResponse.error, ctx.redaction) : null,
            code: typeof rpc.stateResponse.code === "string" ? rpc.stateResponse.code : null,
            model: isPlainObject(rpc.stateResponse.model)
              ? {
                  provider:
                    typeof rpc.stateResponse.model.provider === "string" ? rpc.stateResponse.model.provider : null,
                  id: typeof rpc.stateResponse.model.id === "string" ? rpc.stateResponse.model.id : null,
                }
              : null,
          };
    record.control = {
      mode: "rpc",
      ready: rpc.ready === true,
      protocolVersion: rpc.protocolVersion ?? null,
      command: "get_available_commands",
      response,
      exitCode: rpc.exitCode ?? null,
      signal: rpc.signal ?? null,
      state,
      model: state?.model ?? null,
      timedOut: rpc.timedOut === true,
      spawnError: rpc.spawnError ?? null,
      durationMs: rpc.durationMs ?? null,
      commandCount: extension.commandCount,
    };
    record.extension = extension;
    record.output = {
      lines: rpc.coverage?.lines ?? 0,
      events: rpc.coverage?.events ?? 0,
      invalidLines: rpc.coverage?.invalidLines ?? 0,
      eventTypes: rpc.coverage?.eventTypes ?? {},
      notices: (rpc.notices ?? []).map((notice) => ({
        level: String(notice?.level ?? "info"),
        source: String(notice?.source ?? ""),
        message: redact(String(notice?.message ?? ""), ctx.redaction),
      })),
    };
    record.modelCallObserved = modelCallObserved;
    record.stderrTail = redact(
      (await readTail(paths.stderr, TAIL_READ_BYTES)).slice(-STDERR_TAIL_CHARS),
      ctx.redaction,
    );
    const reasons = [];
    if (rpc.spawnError) reasons.push(`OMP RPC did not start: ${rpc.spawnError}`);
    if (rpc.timedOut) reasons.push("OMP RPC timed out before the command catalog was read");
    if (state === null) reasons.push("OMP RPC did not answer get_state");
    else if (state.success !== true) reasons.push(`get_state failed: ${state.error ?? state.code ?? "unknown error"}`);
    else if (state.model?.provider !== PROBE_PROVIDER || state.model?.id !== PROBE_MODEL_ID)
      reasons.push(`active model ${state.model?.provider ?? "?"}/${state.model?.id ?? "?"} is not ${PROBE_MODEL}`);
    if (rpc.ready !== true) reasons.push("OMP RPC did not emit ready");
    if (response === null) reasons.push("OMP RPC did not answer get_available_commands");
    else if (response.success !== true)
      reasons.push(`get_available_commands failed: ${response.error ?? response.code ?? "unknown error"}`);
    if (!extension.ok)
      reasons.push(
        variant === "freehand"
          ? `Freehand extension command "${FREEHAND_COMMAND}" is not in the RPC catalog`
          : `stock profile exposes the Freehand extension command "${FREEHAND_COMMAND}"`,
      );
    if (modelCallObserved) reasons.push("an agent turn or assistant usage was observed during an offline probe");
    if (rpc.exitCode !== 0) reasons.push(`OMP RPC exited ${rpc.exitCode ?? "without a code"}`);
    if (!(rpc.coverage?.events > 0)) reasons.push("OMP RPC emitted no JSON frames");
    record.ok = reasons.length === 0;
    record.reason = record.ok ? null : redact(reasons.join("; "), ctx.redaction);
    return record;
  } catch (error) {
    record.reason = redact(String(error?.message ?? error), ctx.redaction);
    return record;
  } finally {
    if (!ctx.config.keepRuns) await fs.rm(paths.runDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runProbe(config, deps = {}) {
  const env = resolveDeps(deps);
  const started = env.now();
  const root = await makeRunRoot(config, env);
  const ctx = buildContext(config, env, root);
  try {
    const ompVersion = await readOmpVersion(ctx);
    const variants = {};
    for (const variant of VARIANTS) variants[variant] = await probeVariant(variant, ctx);
    return {
      schema: SCHEMA,
      mode: "probe",
      startedAt: started.toISOString(),
      finishedAt: env.now().toISOString(),
      modelFixture: {
        native: "models.yml",
        provider: PROBE_PROVIDER,
        model: PROBE_MODEL_ID,
        baseUrl: PROBE_BASE_URL,
        credential: "unused dummy literal",
      },
      freehand: {
        plugin: PLUGIN,
        repo: config.repoRoot,
        manifestVersion: config.freehandVersion,
        presetRequested: config.freehandPreset,
      },
      variants,
      ok: variants.stock.ok && variants.freehand.ok,
      note: 'No provider account or model call: the probe writes a native models.yml whose only provider is loopback (127.0.0.1:1) with the dummy literal apiKey "unused", then reads OMP RPC\'s slash-command catalog. The Freehand catalog entry is the activation evidence; an agent turn or assistant usage fails the probe.',
    };
  } finally {
    if (!config.keepRuns) await fs.rm(root.dir, { recursive: true, force: true }).catch(() => {});
  }
}

const median = (values) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const mean = (values) => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);

function countBy(items, keyOf) {
  const counts = {};
  for (const item of items) {
    const key = keyOf(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// An aggregate is null unless every executed run reported the value; unknown is never summed as zero.
function sumComplete(records, read) {
  if (records.length === 0) return null;
  const values = records.map(read);
  return values.every(isFiniteNumber) ? round(values.reduce((a, b) => a + b, 0)) : null;
}

export function summarizeVariant(records) {
  const executed = records.filter((record) => record.status === "verified" || record.status === "unverified");
  const verified = records.filter((record) => record.status === "verified").length;
  const ompOk = executed.filter((record) => record.ompExit?.ok === true).length;
  const complete = (record) => record.usage?.complete === true;
  const token = (key) => (record) => (complete(record) ? record.usage.tokens[key] : null);
  const totals = {
    input: sumComplete(executed, token("input")),
    output: sumComplete(executed, token("output")),
    cacheRead: sumComplete(executed, token("cacheRead")),
    cacheWrite: sumComplete(executed, token("cacheWrite")),
    totalTokens: sumComplete(executed, token("totalTokens")),
    costUsd: sumComplete(executed, (record) => (complete(record) ? record.usage.costUsd : null)),
  };
  const cacheBase =
    totals.input !== null && totals.cacheRead !== null && totals.cacheWrite !== null
      ? totals.input + totals.cacheRead + totals.cacheWrite
      : null;
  const elapsed = executed.map((record) => record.elapsedMs).filter(isFiniteNumber);
  const meanElapsed = mean(elapsed);
  return {
    attempted: records.length,
    executed: executed.length,
    verified,
    verifiedRate: executed.length > 0 ? round(verified / executed.length) : null,
    ompExitOk: ompOk,
    ompExitOkRate: executed.length > 0 ? round(ompOk / executed.length) : null,
    harnessFailures: records.length - executed.length,
    statusCounts: countBy(records, (record) => record.status),
    stopReasons: countBy(
      executed.filter((record) => record.ompExit?.stopReason),
      (record) => record.ompExit.stopReason,
    ),
    completeUsageRuns: executed.filter(complete).length,
    contextKnownRuns: executed.filter((record) => isFiniteNumber(record.usage?.contextTokens)).length,
    costUnknownRuns: executed.filter((record) => !isFiniteNumber(record.usage?.costUsd)).length,
    totals,
    cacheHitRatio: cacheBase !== null && cacheBase > 0 ? round(totals.cacheRead / cacheBase) : null,
    medianElapsedMs: median(elapsed),
    meanElapsedMs: meanElapsed === null ? null : Math.round(meanElapsed),
  };
}

const ratio = (stock, freehand) =>
  isFiniteNumber(stock) && isFiniteNumber(freehand) && stock > 0 ? round(freehand / stock) : null;

export function compareVariants(stock, freehand) {
  const pair = (a, b) => ({ stock: a, freehand: b, ratioFreehandOverStock: ratio(a, b) });
  return {
    verifiedRate: pair(stock.verifiedRate, freehand.verifiedRate),
    totalTokens: pair(stock.totals.totalTokens, freehand.totals.totalTokens),
    costUsd: pair(stock.totals.costUsd, freehand.totals.costUsd),
    medianElapsedMs: pair(stock.medianElapsedMs, freehand.medianElapsedMs),
    note: "A ratio is null unless both sides are complete. Read it with the caveats: n is small and this is one model at one effort.",
  };
}

function checkExecutedParity(records) {
  const strip = (argv) => argv.filter((arg) => arg !== "--no-extensions");
  const groups = new Map();
  for (const record of records) {
    const key = `${record.fixture}#${record.repeat}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  const mismatches = [];
  let pairs = 0;
  for (const [key, group] of groups) {
    const stock = group.find((record) => record.variant === "stock");
    const freehand = group.find((record) => record.variant === "freehand");
    if (!stock || !freehand) continue;
    pairs += 1;
    if (stock.workspace?.sha256Before !== freehand.workspace?.sha256Before)
      mismatches.push(`${key}: pristine workspace differs`);
    if (JSON.stringify(strip(stock.argv)) !== JSON.stringify(strip(freehand.argv)))
      mismatches.push(`${key}: executed argv differs beyond --no-extensions`);
  }
  return { ok: mismatches.length === 0, pairs, mismatches };
}

const fixtureMeta = (fixture) => ({
  id: fixture.id,
  bugModules: fixture.bugModules,
  fileCount: fixture.fileCount,
  bytes: fixture.bytes,
  manifestSha256: fixture.manifestSha256,
  promptSha256: fixture.promptSha256,
});

const ISOLATION = Object.freeze([
  "--profile omp-bench (fresh per run, under the run root)",
  "--offline --no-lsp --no-context-files --no-rules",
  "--only-mcp=bench-none",
  "--config overlay with memory.backend off",
  "--session-dir inside the run directory",
  "stock: --no-extensions; freehand: plugin linked and preset set in its profile, no --no-extensions",
]);

function buildMatrixReport({
  config,
  ompVersion,
  fixtures,
  preflight,
  plan,
  records,
  started,
  finished,
  userConfigBefore,
  userConfigAfter,
  root,
}) {
  const variantRecords = (variant) => records.filter((record) => record.variant === variant);
  const stockRuns = variantRecords("stock");
  const freehandRuns = variantRecords("freehand");
  const stock = summarizeVariant(stockRuns);
  const freehand = summarizeVariant(freehandRuns);
  const userUnchanged = JSON.stringify(userConfigBefore) === JSON.stringify(userConfigAfter);
  return {
    schema: SCHEMA,
    mode: "matrix",
    startedAt: started.toISOString(),
    finishedAt: finished.toISOString(),
    ompCommand: config.ompCommand,
    ompVersion,
    config: {
      model: config.model,
      effort: config.effort,
      maxTimeSec: config.maxTimeSec,
      maxCostUsd: config.maxCostUsd,
      repeats: config.repeats,
      fixtures: config.fixtures,
      freehandPreset: config.freehandPreset,
      passEnvNames: config.passEnv,
      modelsConfigProvided: config.modelsConfig !== undefined,
    },
    freehand: {
      plugin: PLUGIN,
      repo: config.repoRoot,
      manifestVersion: config.freehandVersion,
      presetRequested: config.freehandPreset,
      activation:
        "native OMP profile: plugin link, plugin config set, verified by plugin list and plugin config list before each run",
    },
    budget: {
      perRunMaxCostUsd: config.maxCostUsd,
      runs: plan.runs.length,
      plannedMaxCostUsd: config.plannedMaxCostUsd,
      ceilings: CEILINGS,
    },
    fixtures: fixtures.map(fixtureMeta),
    fixturePreflight: preflight,
    plan: { runs: plan.runs.length, executed: records.length, notRun: plan.runs.length - records.length },
    parity: { plan: plan.parity, executed: checkExecutedParity(records) },
    variants: {
      stock: { summary: stock, runs: stockRuns },
      freehand: { summary: freehand, runs: freehandRuns },
    },
    comparison: compareVariants(stock, freehand),
    guards: {
      userConfig: { unchanged: userUnchanged, before: userConfigBefore, after: userConfigAfter },
      isolation: ISOLATION,
      credentialsRecorded: false,
    },
    keptRunRoot: config.keepRuns ? root.dir : null,
    caveats: CAVEATS,
  };
}

function describeMatrixPlan(config, fixtures, plan) {
  return {
    schema: SCHEMA,
    mode: "plan",
    executed: false,
    note: "Nothing was spawned and no model was called. Add --execute to run exactly this plan through OMP (model calls).",
    ompCommand: config.ompCommand,
    freehand: {
      repo: config.repoRoot,
      manifestVersion: config.freehandVersion,
      presetRequested: config.freehandPreset,
    },
    budget: {
      perRunMaxCostUsd: config.maxCostUsd,
      runs: plan.runs.length,
      plannedMaxCostUsd: config.plannedMaxCostUsd,
      ceilings: CEILINGS,
    },
    fixtures: fixtures.map(fixtureMeta),
    parity: plan.parity,
    runs: plan.runs.map((run) => ({
      id: run.id,
      sequence: run.sequence,
      repeat: run.repeat,
      fixture: run.fixture,
      variant: run.variant,
      pairOrder: run.pairOrder,
      argv: displayArgv(run.argv, run.promptSha256),
      setup: run.setup.map((step) => ({ name: step.name, args: step.args })),
    })),
  };
}

function describeProbePlan(config) {
  return {
    schema: SCHEMA,
    mode: "probe-plan",
    executed: false,
    note: "Nothing was spawned and no provider account is used. Add --execute to write the loopback models.yml, run native setup and read OMP RPC's slash-command catalog; no model call.",
    ompCommand: config.ompCommand,
    modelFixture: {
      native: "models.yml",
      provider: PROBE_PROVIDER,
      model: PROBE_MODEL_ID,
      baseUrl: PROBE_BASE_URL,
      credential: "unused dummy literal",
    },
    freehand: {
      repo: config.repoRoot,
      manifestVersion: config.freehandVersion,
      presetRequested: config.freehandPreset,
    },
    steps: VARIANTS.map((variant) => ({
      variant,
      setup: buildSetupSteps({ variant, repoRoot: config.repoRoot, freehandPreset: config.freehandPreset }).map(
        (step) => ({ name: step.name, args: step.args }),
      ),
      rpc: {
        args: buildProbeRpcArgs({ variant }),
        request: { id: `probe-${variant}-commands`, type: "get_available_commands" },
        expect: variant === "freehand" ? `extension command ${FREEHAND_COMMAND}` : "no Freehand extension command",
      },
    })),
  };
}
export function exitCodeFor(report) {
  if (report.mode === "probe") return report.ok ? 0 : 1;
  const harness = report.variants.stock.summary.harnessFailures + report.variants.freehand.summary.harnessFailures;
  return report.guards.userConfig.unchanged && harness === 0 ? 0 : 1;
}

export const USAGE = `Usage: node scripts/benchmark-omp.mjs [options]

Plan (default; spawns nothing, calls no model):
  node scripts/benchmark-omp.mjs --model <provider/id> --effort <level> --max-time <dur> --max-cost <usd> --freehand-preset <preset>

Run (operator-invoked; OMP calls the named model):
  ...the same options... --execute --out report.json

Offline probe (real OMP startup, loopback models.yml, RPC command catalog, no credentials, no model call):
  node scripts/benchmark-omp.mjs --probe --freehand-preset <preset> --execute --out probe.json

Options:
  --model <id>           OMP model, passed as --model. Required for a matrix run.
  --effort <level>       One of ${EFFORTS.join(", ")}. Passed as --thinking.
  --max-time <dur>       Per-run OMP --max-time: seconds, or 10m / 1h. Above 0, at most ${CEILINGS.maxTimeSec}s.
  --max-cost <usd>       Per-run OMP --max-cost in USD. Above 0, at most ${CEILINGS.maxCostUsdPerRun}.
  --repeats <n>          Repeats per fixture and variant, 1-${CEILINGS.maxRepeats}. Default ${DEFAULT_REPEATS}.
  --fixtures <list>      short, long, or short,long (default). Every run gets a fresh copy.
  --freehand-preset <p>  Active Freehand preset routed to the main agent (agents main=<p>) in the disposable profile. Required. Not stock, off or inherit.
  --freehand-repo <dir>  Freehand plugin folder. Default: this repository.
  --omp <path>           OMP executable (default: omp on PATH). Windows .cmd/.bat shims are refused.
  --models-config <file> Matrix only: benchmark models.yml copied into each disposable profile. Probe always writes its own loopback-only models.yml.
  --pass-env <NAME>      Matrix only: forward one environment variable to OMP, e.g. a provider key. Repeatable or comma-separated. The probe never forwards it. Only names are recorded.
  --run-root <dir>       Parent for the run tree. Default: OS temp. Must be outside the repository and ~/.omp.
  --out <file>           Write the JSON report to a file. Default: stdout.
  --keep-runs            Keep run directories (workspaces, logs, profiles).
  --fail-fast            Stop at the first harness error, activation failure or OMP non-zero exit.
  --execute              Spawn OMP. Without it nothing runs and the plan is printed.
  --probe                Offline plumbing check instead of the matrix.
  -h, --help             Show this help.

Ceilings, checked before anything runs: max-time <= ${CEILINGS.maxTimeSec}s; max-cost <= ${CEILINGS.maxCostUsdPerRun} USD per run; runs <= ${CEILINGS.maxRuns}; runs x max-cost <= ${CEILINGS.maxTotalCostUsd} USD.
Exit codes: 0 report written; 1 harness, activation or user-config guard failure; 2 usage or ceiling violation.
Isolation: each run gets its own HOME, USERPROFILE, APPDATA, LOCALAPPDATA and TEMP under the run root, a fresh fixture copy and a fresh --profile. The real ~/.omp is hashed before and after and never written.
`;

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text));
  let raw;
  try {
    raw = parseCli(argv);
  } catch (error) {
    stderr(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (raw.help) {
    stdout(USAGE);
    return 0;
  }
  let config;
  try {
    config = await resolveConfig(raw, deps);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr(`${error.message}\n`);
      return 2;
    }
    stderr(`${redact(String(error?.message ?? error))}\n`);
    return 1;
  }
  if (!config.execute) {
    const preview = config.probe
      ? describeProbePlan(config)
      : (() => {
          const fixtures = config.fixtures.map((id) => buildFixture(id));
          return describeMatrixPlan(
            config,
            fixtures,
            buildMatrixPlan({
              fixtures,
              repeats: config.repeats,
              model: config.model,
              effort: config.effort,
              maxTimeSec: config.maxTimeSec,
              maxCostUsd: config.maxCostUsd,
              freehandPreset: config.freehandPreset,
              repoRoot: config.repoRoot,
            }),
          );
        })();
    stdout(`${JSON.stringify(preview, null, 2)}\n`);
    return 0;
  }
  try {
    const report = config.probe ? await runProbe(config, deps) : await runBenchmark(config, deps);
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (config.out) {
      await fs.mkdir(path.dirname(config.out), { recursive: true });
      await fs.writeFile(config.out, text, "utf8");
      stderr(`report written: ${config.out}\n`);
    } else {
      stdout(text);
    }
    return exitCodeFor(report);
  } catch (error) {
    stderr(`benchmark failed: ${redact(String(error?.message ?? error))}\n`);
    return 1;
  }
}

const isEntry = (() => {
  try {
    return (
      process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();
if (isEntry) process.exitCode = await main();
