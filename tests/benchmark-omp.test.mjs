import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  FIXTURE_IDS,
  PROBE_BASE_URL,
  PROBE_MODEL,
  PROBE_MODEL_ID,
  PROBE_MODELS_YML,
  PROBE_PROVIDER,
  SCHEMA,
  USAGE,
  UsageError,
  assertIsolatedHome,
  assertProbeModelsConfig,
  buildChildEnv,
  buildFixture,
  buildMatrixPlan,
  buildProbeRpcArgs,
  buildVerifierSource,
  changedFiles,
  checkOmpCommand,
  checkParity,
  checkPassEnvName,
  exitCodeFor,
  hashTree,
  interpretVerification,
  isSameOrInside,
  main,
  materializeFixture,
  parseCli,
  parseDurationSec,
  parseMaxCostUsd,
  probeModelsConfigProblem,
  redact,
  resolveConfig,
  resolveRunArgs,
  runBenchmark,
  runProbe,
  rpcProbeSession,
  spawnProcess,
  summarizeEventFile,
  summarizeOmpEvents,
  writeProbeModelsConfig,
} from "../scripts/benchmark-omp.mjs";

const FIXED_NOW = new Date("2026-12-11T00:00:00.000Z");
const ENV = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" };

// Scripted fakes only: no OMP binary, no network, no account. The verifier is real local node.
async function makeRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bench-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function makeFakeRepo(root) {
  const repo = path.join(root, "freehand-repo");
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "omp-freehand",
      version: "0.40.1",
      omp: {
        name: "Freehand",
        extensions: ["./src/index.ts"],
        settings: {
          preset: {
            type: "enum",
            default: "inherit",
            values: ["inherit", "unchained", "freehand", "balanced", "native", "stock", "off"],
          },
        },
      },
    }),
  );
  return repo;
}

function usageEvents(cost) {
  const usage = { input: 1000, output: 80, cacheRead: 400, cacheWrite: 50, totalTokens: 1530 };
  if (cost !== undefined) usage.cost = { total: cost };
  return [
    { type: "session", id: "session-test", version: 3 },
    { type: "agent_start" },
    { type: "message_end", message: { id: "msg-1", role: "assistant", usage } },
    { type: "agent_end", messages: [] },
  ];
}

// Stock keeps the seeded bug and reports cost; Freehand applies the fix and reports no cost (unknown).
const DEFAULT_OMP = {
  stock: { fix: false, exitCode: 0, events: usageEvents(0.02) },
  freehand: { fix: true, exitCode: 0, events: usageEvents(undefined) },
};

async function writeResult(spec, result) {
  await fs.writeFile(spec.stdoutPath, result.stdout ?? "");
  await fs.writeFile(spec.stderrPath, result.stderr ?? "");
  return {
    exitCode: result.exitCode === undefined ? 0 : result.exitCode,
    signal: null,
    timedOut: result.timedOut === true,
    spawnError: result.spawnError ?? null,
    durationMs: result.durationMs ?? 10,
  };
}

function fakeHost(scenario = {}) {
  const calls = [];
  const variantOf = (spec) =>
    /-stock[\\/]/.test(spec.cwd) ? "stock" : /-freehand[\\/]/.test(spec.cwd) ? "freehand" : "unknown";
  const runProcess = async (spec) => {
    calls.push(spec);
    if (spec.command === process.execPath) return spawnProcess(spec);
    if (spec.args[0] === "--version") return writeResult(spec, { stdout: "omp/19.5.0\n" });
    const variant = variantOf(spec);
    if (spec.args.includes("plugin")) {
      const text = spec.args.join(" ");
      let stdout = "";
      if (text.endsWith(" plugin list --json")) {
        stdout = JSON.stringify({
          npm: variant === "freehand" ? [{ name: "omp-freehand", version: "0.40.1", enabled: true }] : [],
        });
      } else if (text.includes(" plugin config list ")) {
        stdout = JSON.stringify({
          settings: { preset: scenario.configPreset ?? "balanced" },
          schema: { preset: { default: "inherit" } },
        });
      }
      return writeResult(spec, { stdout });
    }
    if (spec.args.includes("-p")) {
      const plan = { ...DEFAULT_OMP[variant], ...(scenario.omp?.[variant] ?? {}) };
      if (plan.throws) throw new Error(plan.throws);
      if (plan.fix) await materializeFixture(buildFixture("short", { fixed: true }), spec.cwd);
      if (plan.mutate) await fs.writeFile(plan.mutate.file, plan.mutate.content);
      return writeResult(spec, {
        stdout: plan.events.map((event) => JSON.stringify(event)).join("\n") + "\n",
        stderr: plan.stderr,
        exitCode: plan.spawnError ? null : plan.exitCode,
        timedOut: plan.timedOut,
        spawnError: plan.spawnError,
        durationMs: 50,
      });
    }
    throw new Error(`unexpected process: ${spec.args.join(" ")}`);
  };
  return { calls, runProcess };
}
function probeRpcResult({ commands = [], ...overrides } = {}) {
  return {
    ready: true,
    protocolVersion: 1,
    commandResponse: { command: "get_available_commands", success: true, error: null, code: null },
    stateResponse: {
      command: "get_state",
      success: true,
      error: null,
      code: null,
      model: { provider: PROBE_PROVIDER, id: PROBE_MODEL_ID },
    },
    commands,
    notices: [],
    modelCallObserved: false,
    exitCode: 0,
    signal: null,
    timedOut: false,
    spawnError: null,
    durationMs: 25,
    coverage: {
      lines: 4,
      events: 4,
      invalidLines: 0,
      eventTypes: { ready: 1, available_commands_update: 1, response: 1 },
    },
    ...overrides,
  };
}

function probeCommands(variant) {
  return variant === "freehand"
    ? [
        { name: "model", source: "builtin" },
        { name: "freehand", source: "extension" },
      ]
    : [{ name: "model", source: "builtin" }];
}

function fakeProbeHost({ commandsFor = probeCommands, rpc = {} } = {}) {
  const host = fakeHost();
  const rpcCalls = [];
  const runRpcProbe = async (spec) => {
    const variant = /probe-(stock|freehand)[\\/]/.exec(spec.cwd)?.[1] ?? "unknown";
    const modelsFile = path.join(spec.env.HOME, ".omp", "profiles", "omp-bench", "agent", "models.yml");
    const modelsText = await fs.readFile(modelsFile, "utf8");
    rpcCalls.push({ spec, variant, modelsText });
    const commands = commandsFor(variant);
    const overrides = typeof rpc === "function" ? rpc({ variant, commands, spec, modelsText }) : rpc;
    return probeRpcResult({ commands, ...overrides });
  };
  return { ...host, runRpcProbe, rpcCalls };
}

function depsFor(root, host, extra = {}) {
  return {
    runProcess: host.runProcess,
    ...(host.runRpcProbe ? { runRpcProbe: host.runRpcProbe } : {}),
    now: () => FIXED_NOW,
    log: () => {},
    tmpRoot: root,
    env: ENV,
    ...extra,
  };
}

async function matrixConfig(root, repo, { repeats = 1, extra = [] } = {}) {
  const argv = [
    "--model",
    "provider/model-x",
    "--effort",
    "low",
    "--max-time",
    "300",
    "--max-cost",
    "0.25",
    "--freehand-preset",
    "balanced",
    "--freehand-repo",
    repo,
    "--run-root",
    root,
    "--fixtures",
    "short",
    "--repeats",
    String(repeats),
    "--execute",
    ...extra,
  ];
  return resolveConfig(parseCli(argv), { realHome: path.join(root, "real-home") });
}

async function runNode(root, label, script, workspace) {
  const stdoutPath = path.join(root, `${label}.out`);
  const result = await spawnProcess({
    command: process.execPath,
    args: [script, workspace],
    cwd: root,
    env: ENV,
    timeoutMs: 60000,
    stdoutPath,
    stderrPath: path.join(root, `${label}.err`),
  });
  return { exitCode: result.exitCode, stdout: await fs.readFile(stdoutPath, "utf8") };
}

test("budget ceilings, boundaries and required flags are enforced before anything runs", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const deps = { realHome: path.join(root, "real-home") };
  const argvFor = (over = {}) => {
    const values = {
      "--model": "provider/m",
      "--effort": "low",
      "--max-time": "600",
      "--max-cost": "0.5",
      "--freehand-preset": "balanced",
      "--freehand-repo": repo,
      "--run-root": root,
      ...over,
    };
    return Object.entries(values).flatMap(([flag, value]) => (value === undefined ? [] : [flag, value]));
  };
  const config = (over) => resolveConfig(parseCli(argvFor(over)), deps);
  const base = await config({});
  assert.equal(base.runCount, 12);
  assert.equal(base.plannedMaxCostUsd, 6);
  assert.equal(base.maxTimeSec, 600);
  assert.equal((await config({ "--max-time": "30m" })).maxTimeSec, 1800);
  assert.equal((await config({ "--max-cost": "2" })).maxCostUsd, 2);
  assert.equal((await config({ "--repeats": "6", "--max-cost": "1" })).plannedMaxCostUsd, 24);
  assert.equal(parseDurationSec("10m"), 600);
  assert.equal(parseDurationSec("1800"), 1800);
  assert.equal(parseMaxCostUsd("0.50"), 0.5);
  assert.throws(() => parseDurationSec("1.5"), UsageError);
  for (const over of [
    { "--max-time": "1801" },
    { "--max-time": "31m" },
    { "--max-time": "0" },
    { "--max-time": "1h" },
    { "--max-cost": "2.01" },
    { "--max-cost": "0" },
    { "--max-cost": "0.00001" },
    { "--repeats": "9" },
    { "--repeats": "0" },
    { "--repeats": "8" },
    { "--repeats": "6", "--max-cost": "2" },
    { "--model": undefined },
    { "--effort": undefined },
    { "--effort": "ultra" },
    { "--max-time": undefined },
    { "--max-cost": undefined },
    { "--freehand-preset": undefined },
    { "--freehand-preset": "stock" },
    { "--freehand-preset": "inherit" },
    { "--freehand-preset": "off" },
    { "--freehand-preset": "nope" },
  ]) {
    await assert.rejects(() => config(over), UsageError, JSON.stringify(over));
  }
});

test("plan mode prints the exact matrix and never spawns a process", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const out = [];
  const spawned = [];
  const code = await main(
    [
      "--model",
      "provider/m",
      "--effort",
      "low",
      "--max-time",
      "300",
      "--max-cost",
      "0.25",
      "--freehand-preset",
      "balanced",
      "--freehand-repo",
      repo,
      "--run-root",
      root,
    ],
    {
      stdout: (text) => out.push(text),
      stderr: () => {},
      realHome: path.join(root, "real-home"),
      runProcess: async (spec) => {
        spawned.push(spec);
        throw new Error("plan mode must not spawn");
      },
    },
  );
  assert.equal(code, 0);
  const plan = JSON.parse(out.join(""));
  assert.equal(plan.mode, "plan");
  assert.equal(plan.executed, false);
  assert.equal(plan.runs.length, 12);
  assert.equal(plan.parity.ok, true);
  assert.equal(spawned.length, 0);
  assert.ok(plan.runs[0].argv.includes("--max-time") && plan.runs[0].argv.includes("300"));
  assert.ok(plan.runs[0].argv.at(-1).startsWith("<prompt sha256:"));
});

test("plan keeps the two variants matched and alternates order across repeats", () => {
  const fixtures = FIXTURE_IDS.map((id) => buildFixture(id));
  const plan = buildMatrixPlan({
    fixtures,
    repeats: 4,
    model: "provider/m",
    effort: "high",
    maxTimeSec: 600,
    maxCostUsd: 0.5,
    freehandPreset: "balanced",
    repoRoot: path.join(os.tmpdir(), "repo"),
  });
  assert.equal(plan.runs.length, 16);
  assert.deepEqual(
    plan.runs.map((run) => run.sequence),
    Array.from({ length: 16 }, (_, i) => i + 1),
  );
  assert.equal(plan.parity.ok, true, plan.parity.mismatches.join("\n"));
  assert.equal(plan.parity.pairs, 8);
  for (const fixture of FIXTURE_IDS) {
    const firsts = [1, 2, 3, 4].map(
      (repeat) => plan.runs.find((run) => run.fixture === fixture && run.repeat === repeat).pairOrder[0],
    );
    for (let i = 1; i < firsts.length; i++)
      assert.notEqual(firsts[i], firsts[i - 1], `${fixture} order must alternate: ${firsts.join(",")}`);
  }
  for (const stock of plan.runs.filter((run) => run.variant === "stock")) {
    const twin = plan.runs.find(
      (run) => run.variant === "freehand" && run.fixture === stock.fixture && run.repeat === stock.repeat,
    );
    assert.deepEqual(
      stock.argv.filter((arg) => arg !== "--no-extensions"),
      twin.argv,
    );
  }
});

test("parity rejects a pair whose model, prompt or preset setup differs", () => {
  const fixtures = [buildFixture("short")];
  const plan = buildMatrixPlan({
    fixtures,
    repeats: 1,
    model: "provider/m",
    effort: "low",
    maxTimeSec: 60,
    maxCostUsd: 0.1,
    freehandPreset: "balanced",
    repoRoot: path.join(os.tmpdir(), "repo"),
  });
  assert.equal(checkParity(plan.runs).ok, true);
  const otherModel = plan.runs.map((run) =>
    run.variant === "freehand"
      ? { ...run, argv: run.argv.map((arg) => (arg === "provider/m" ? "provider/other" : arg)) }
      : run,
  );
  assert.match(checkParity(otherModel).mismatches.join("\n"), /argv differs/);
  const otherPrompt = plan.runs.map((run) => (run.variant === "freehand" ? { ...run, promptSha256: "deadbeef" } : run));
  assert.match(checkParity(otherPrompt).mismatches.join("\n"), /prompt or fixture differs/);
  const noPreset = plan.runs.map((run) =>
    run.variant === "freehand" ? { ...run, setup: run.setup.filter((step) => step.name !== "freehand-preset") } : run,
  );
  assert.match(checkParity(noPreset).mismatches.join("\n"), /must set its preset/);
  assert.equal(checkParity(plan.runs.filter((run) => run.variant === "stock")).ok, false);
});

test("arg forwarding: exact OMP argv and native setup per variant", () => {
  const fixtures = [buildFixture("short")];
  const plan = buildMatrixPlan({
    fixtures,
    repeats: 1,
    model: "provider/m",
    effort: "xhigh",
    maxTimeSec: 540,
    maxCostUsd: 0.75,
    freehandPreset: "balanced",
    repoRoot: "C:/repo",
  });
  for (const run of plan.runs) {
    const { argv } = run;
    const value = (flag) => argv[argv.indexOf(flag) + 1];
    assert.ok(argv.includes("-p"));
    assert.equal(value("--profile"), "omp-bench");
    assert.equal(value("--mode"), "json");
    assert.equal(value("--model"), "provider/m");
    assert.equal(value("--thinking"), "xhigh");
    assert.equal(value("--max-time"), "540");
    assert.equal(value("--max-cost"), "0.75");
    assert.equal(value("--config"), "{{RUN}}/overlay.yml");
    assert.equal(value("--session-dir"), "{{RUN}}/sessions");
    for (const flag of ["--offline", "--no-lsp", "--no-rules", "--no-context-files", "--only-mcp=bench-none"])
      assert.ok(argv.includes(flag), flag);
    assert.equal(argv.at(-1), fixtures[0].prompt);
  }
  const stock = plan.runs.find((run) => run.variant === "stock");
  const freehand = plan.runs.find((run) => run.variant === "freehand");
  assert.equal(stock.argv.includes("--no-extensions"), true);
  assert.equal(freehand.argv.includes("--no-extensions"), false);
  assert.deepEqual(
    stock.setup.map((step) => step.args),
    [["--profile", "omp-bench", "plugin", "list", "--json"]],
  );
  assert.deepEqual(
    freehand.setup.map((step) => step.args),
    [
      ["--profile", "omp-bench", "plugin", "link", "C:/repo"],
      ["--profile", "omp-bench", "plugin", "config", "set", "omp-freehand", "preset", "balanced"],
      ["--profile", "omp-bench", "plugin", "list", "--json"],
      ["--profile", "omp-bench", "plugin", "config", "list", "omp-freehand", "--json"],
    ],
  );
  assert.deepEqual(resolveRunArgs(["--config", "{{RUN}}/overlay.yml"], path.join(os.tmpdir(), "r1")), [
    "--config",
    path.join(os.tmpdir(), "r1", "overlay.yml"),
  ]);
});

test("child environment is an allowlist rooted in the disposable HOME", () => {
  const home = path.join(os.tmpdir(), "bench-run", "home");
  const tmp = path.join(os.tmpdir(), "bench-run", "tmp");
  const source = {
    PATH: "/usr/bin",
    SystemRoot: "C:\\Windows",
    HOME: "/real/home",
    USERPROFILE: "C:\\real",
    OMP_PROFILE: "work",
    PI_CODING_AGENT_DIR: "/real/agent",
    XDG_CONFIG_HOME: "/real/xdg",
    TERN_PANE: "7",
    TERM_PROGRAM: "Tern",
    ANTHROPIC_API_KEY: "sk-test-value-1234567890",
    UNRELATED: "x",
  };
  const env = buildChildEnv({ home, tmp, source, platform: "win32" });
  assert.equal(env.HOME, home);
  assert.equal(env.USERPROFILE, home);
  assert.equal(env.APPDATA, path.join(home, "AppData", "Roaming"));
  assert.equal(env.LOCALAPPDATA, path.join(home, "AppData", "Local"));
  assert.equal(env.TEMP, tmp);
  assert.equal(env.OMP_SKIP_SETUP, "1");
  assert.equal(env.PATH, "/usr/bin");
  for (const name of [
    "OMP_PROFILE",
    "PI_CODING_AGENT_DIR",
    "XDG_CONFIG_HOME",
    "TERN_PANE",
    "TERM_PROGRAM",
    "ANTHROPIC_API_KEY",
    "UNRELATED",
  ]) {
    assert.equal(Object.hasOwn(env, name), false, name);
  }
  assert.equal(
    buildChildEnv({ home, tmp, passEnv: ["ANTHROPIC_API_KEY"], source }).ANTHROPIC_API_KEY,
    "sk-test-value-1234567890",
  );
});

test("child env and HOME guard follow the injected platform", () => {
  const home = path.join(os.tmpdir(), "bench-run", "home");
  const tmp = path.join(os.tmpdir(), "bench-run", "tmp");
  for (const platform of ["linux", "darwin"]) {
    const env = buildChildEnv({ home, tmp, source: {}, platform });
    assert.equal(env.HOME, home, platform);
    assert.equal(env.TMPDIR, tmp, platform);
    assert.equal(env.TEMP, tmp, platform);
    assert.equal(Object.hasOwn(env, "APPDATA"), false, platform);
    assert.equal(Object.hasOwn(env, "LOCALAPPDATA"), false, platform);
  }
  const realHome = path.join(os.tmpdir(), "real-home-case");
  const caseVariant = path.join(os.tmpdir(), "REAL-HOME-CASE");
  assert.throws(() => assertIsolatedHome(caseVariant, realHome, "darwin"), /real user configuration/);
  assert.equal(assertIsolatedHome(caseVariant, realHome, "linux"), path.resolve(caseVariant));
});

test("redaction scrubs a path written with either separator", () => {
  assert.equal(
    redact("at C:/repo/x.ts and C:\\repo\\x.ts", { paths: [["C:/repo", "[repo]"]] }),
    "at [repo]/x.ts and [repo]\\x.ts",
  );
  assert.equal(
    redact("at C:/repo/x.ts and C:\\repo\\x.ts", { paths: [["C:\\repo", "[repo]"]] }),
    "at [repo]/x.ts and [repo]\\x.ts",
  );
});

test("the benchmark HOME may not be the real home or reach into the real .omp", () => {
  const realHome = path.join(os.tmpdir(), "real-home-x");
  assert.throws(() => assertIsolatedHome(realHome, realHome, "linux"), /real user configuration/);
  assert.throws(
    () => assertIsolatedHome(path.join(realHome, ".omp", "agent"), realHome, "linux"),
    /real user configuration/,
  );
  const fresh = path.join(os.tmpdir(), "bench-x", "home");
  assert.equal(assertIsolatedHome(fresh, realHome, "linux"), path.resolve(fresh));
  const base = path.join(os.tmpdir(), "iso-x");
  assert.equal(isSameOrInside(path.join(base, "a"), base), true);
  assert.equal(isSameOrInside(base, base), true);
  assert.equal(isSameOrInside(os.tmpdir(), base), false);
});

test("pass-env refuses isolation overrides, Windows shims are refused, and redaction scrubs credentials", () => {
  assert.match(checkPassEnvName("HOME"), /isolation/);
  assert.match(checkPassEnvName("XDG_DATA_HOME"), /isolation/);
  assert.match(checkPassEnvName("PI_CODING_AGENT_DIR"), /isolation/);
  assert.match(checkPassEnvName("1BAD"), /not a valid/);
  assert.equal(checkPassEnvName("OPENAI_API_KEY"), null);
  assert.match(checkOmpCommand("C:/tools/omp.cmd", "win32"), /shim/);
  assert.match(checkOmpCommand("omp.bat", "win32"), /shim/);
  assert.equal(checkOmpCommand("C:/tools/omp.exe", "win32"), null);
  assert.equal(checkOmpCommand("omp", "win32"), null);
  assert.equal(checkOmpCommand("omp.cmd", "linux"), null);
  assert.equal(redact("Bearer abcdefghijklmnop"), "Bearer [redacted]");
  assert.doesNotMatch(redact("token=abc123456789xyz"), /abc123456789xyz/);
  assert.match(redact("C:\\Users\\me\\x", { paths: [["C:\\Users\\me", "<home>"]] }), /^<home>/);
});

test("JSON usage: complete usage; unknown events and fields recorded; bad lines counted", () => {
  const summary = summarizeOmpEvents([
    JSON.stringify({ type: "session", id: "s-1", version: 3 }),
    JSON.stringify({ type: "agent_start" }),
    JSON.stringify({ type: "future_event", payload: { anything: true } }),
    JSON.stringify({ type: "message_end", message: { role: "user", content: "hi" } }),
    JSON.stringify({
      type: "message_end",
      message: {
        id: "a1",
        role: "assistant",
        usage: {
          input: 100,
          output: 20,
          cacheRead: 50,
          cacheWrite: 10,
          totalTokens: 180,
          cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
          mysteryField: 7,
        },
      },
    }),
    "not json at all",
    JSON.stringify({
      type: "message_end",
      message: {
        id: "a2",
        role: "assistant",
        usage: { input: 200, output: 30, cacheRead: 150, cacheWrite: 0, totalTokens: 380, cost: { total: 0.5 } },
      },
    }),
    JSON.stringify({ type: "agent_end", messages: [] }),
  ]);
  assert.equal(summary.source, "message_end");
  assert.equal(summary.complete, true);
  assert.deepEqual(summary.tokens, { input: 300, output: 50, cacheRead: 200, cacheWrite: 10, totalTokens: 560 });
  assert.equal(summary.costUsd, 0.83);
  assert.equal(summary.contextTokens, 350);
  assert.equal(summary.peakContextTokens, 350);
  assert.equal(summary.coverage.lines, 8);
  assert.equal(summary.coverage.events, 7);
  assert.equal(summary.coverage.invalidLines, 1);
  assert.equal(summary.coverage.assistantMessages, 2);
  assert.equal(summary.coverage.usageCoverage, 1);
  assert.deepEqual(summary.unknownEventTypes, ["future_event"]);
  assert.deepEqual(summary.unknownUsageFields, ["mysteryField"]);
  assert.equal(summary.costCapSignal, false);
});

test("missing usage or cost stays unknown (null), never zero", () => {
  const partial = summarizeOmpEvents([
    JSON.stringify({ type: "message_end", message: { id: "x1", role: "assistant", usage: { input: 10, output: 1 } } }),
    JSON.stringify({ type: "message_end", message: { id: "x2", role: "assistant" } }),
  ]);
  assert.equal(partial.complete, false);
  assert.equal(partial.tokens.input, null);
  assert.equal(partial.costUsd, null);
  assert.equal(partial.coverage.usageCoverage, 0.5);
  const none = summarizeOmpEvents([JSON.stringify({ type: "agent_start" })]);
  assert.equal(none.source, "none");
  assert.equal(none.complete, false);
  assert.equal(none.contextTokens, null);
  assert.equal(none.costUsd, null);
  assert.equal(none.coverage.usageCoverage, null);
  const noCost = summarizeOmpEvents([
    JSON.stringify({
      type: "message_end",
      message: {
        id: "c1",
        role: "assistant",
        usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7 },
      },
    }),
  ]);
  assert.equal(noCost.complete, true);
  assert.equal(noCost.tokens.input, 5);
  assert.equal(noCost.costUsd, null);
});

test("agent_end is a fallback only, and a cost-cap message is detected", () => {
  const fallback = summarizeOmpEvents([
    JSON.stringify({
      type: "agent_end",
      messages: [
        {
          role: "assistant",
          id: "z",
          usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { total: 0.01 } },
        },
      ],
    }),
  ]);
  assert.equal(fallback.source, "agent_end");
  assert.equal(fallback.tokens.output, 4);
  assert.equal(fallback.costUsd, 0.01);
  const capped = summarizeOmpEvents([
    JSON.stringify({
      type: "prompt_result",
      status: "error",
      error: { code: "cost_cap", message: "Cost cap reached: this session spent 0.25 of its 0.25 cap" },
    }),
  ]);
  assert.equal(capped.costCapSignal, true);
});

test("summarizeEventFile reads a JSONL log and treats a missing file as no events", async (t) => {
  const root = await makeRoot(t);
  const file = path.join(root, "stdout.jsonl");
  await fs.writeFile(
    file,
    usageEvents(0.02)
      .map((event) => JSON.stringify(event))
      .join("\n") + "\n",
  );
  const fromFile = await summarizeEventFile(file);
  assert.equal(fromFile.tokens.input, 1000);
  assert.equal(fromFile.costUsd, 0.02);
  const missing = await summarizeEventFile(path.join(root, "absent.jsonl"));
  assert.equal(missing.source, "none");
  assert.equal(missing.coverage.lines, 0);
});

test("failure verifier: exit 1, invalid output, timeout and spawn errors never count as verified", () => {
  const pass = JSON.stringify({
    passed: true,
    checksTotal: 1,
    checksFailed: 0,
    casesTotal: 8,
    casesFailed: 0,
    failures: [],
  });
  assert.equal(interpretVerification({ exitCode: 0, stdoutText: pass }).passed, true);
  const failing = interpretVerification({
    exitCode: 1,
    stdoutText: JSON.stringify({
      passed: false,
      checksTotal: 1,
      checksFailed: 1,
      casesTotal: 8,
      casesFailed: 2,
      failures: ['src/slug.mjs slugify expected "a" got "b" api_key=sk-abcdefghijklmnop'],
    }),
  });
  assert.equal(failing.passed, false);
  assert.equal(failing.checksFailed, 1);
  assert.doesNotMatch(failing.failures[0], /sk-abcdefghijklmnop/);
  assert.equal(interpretVerification({ exitCode: 0, stdoutText: "garbage" }).passed, false);
  assert.equal(interpretVerification({ exitCode: 0, stdoutText: "garbage" }).outputValid, false);
  assert.equal(interpretVerification({ exitCode: 0, timedOut: true, stdoutText: pass }).passed, false);
  assert.equal(interpretVerification({ exitCode: null, spawnError: "ENOENT", stdoutText: pass }).passed, false);
  assert.equal(interpretVerification({ exitCode: 1, stdoutText: pass }).passed, false);
});

test("the generated verifier fails each seeded pristine fixture and passes the fixed one", async (t) => {
  const root = await makeRoot(t);
  for (const id of FIXTURE_IDS) {
    const fixture = buildFixture(id);
    const script = path.join(root, `${id}-verify.mjs`);
    const pristine = path.join(root, `${id}-pristine`);
    const fixed = path.join(root, `${id}-fixed`);
    await fs.writeFile(script, buildVerifierSource(fixture.checks));
    await materializeFixture(fixture, pristine);
    await materializeFixture(buildFixture(id, { fixed: true }), fixed);
    const bad = await runNode(root, `${id}-bad`, script, pristine);
    const good = await runNode(root, `${id}-good`, script, fixed);
    assert.equal(bad.exitCode, 1, id);
    assert.equal(
      interpretVerification({ exitCode: bad.exitCode, stdoutText: bad.stdout }).checksFailed,
      fixture.bugModules,
      id,
    );
    assert.equal(good.exitCode, 0, id);
    assert.equal(interpretVerification({ exitCode: good.exitCode, stdoutText: good.stdout }).passed, true, id);
  }
});

test("fixtures are deterministic, and the fixed variant differs only in its seeded bugs", () => {
  for (const id of FIXTURE_IDS) {
    assert.equal(buildFixture(id).manifestSha256, buildFixture(id).manifestSha256);
    assert.notEqual(buildFixture(id).manifestSha256, buildFixture(id, { fixed: true }).manifestSha256);
  }
  assert.equal(buildFixture("short").bugModules, 1);
  assert.equal(buildFixture("long").bugModules, 6);
  assert.equal(buildFixture("long").fileCount, 6);
  assert.ok(buildFixture("long").bytes > buildFixture("short").bytes * 10);
});

test("the process seam returns exit codes, writes output files, kills on timeout and reports spawn errors", async (t) => {
  const root = await makeRoot(t);
  const stdoutPath = path.join(root, "out.txt");
  const stderrPath = path.join(root, "err.txt");
  const ok = await spawnProcess({
    command: process.execPath,
    args: ["-e", "process.stdout.write('hello'); process.stderr.write('warn'); process.exit(3);"],
    cwd: root,
    env: ENV,
    timeoutMs: 60000,
    stdoutPath,
    stderrPath,
  });
  assert.equal(ok.exitCode, 3);
  assert.equal(ok.timedOut, false);
  assert.equal(ok.spawnError, null);
  assert.equal(await fs.readFile(stdoutPath, "utf8"), "hello");
  assert.equal(await fs.readFile(stderrPath, "utf8"), "warn");
  const slow = await spawnProcess({
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 60000);"],
    cwd: root,
    env: ENV,
    timeoutMs: 300,
    graceMs: 10000,
    stdoutPath,
    stderrPath,
  });
  assert.equal(slow.timedOut, true);
  const missing = await spawnProcess({
    command: path.join(root, "no-such-omp-binary"),
    args: [],
    cwd: root,
    env: ENV,
    timeoutMs: 10000,
    stdoutPath,
    stderrPath,
  });
  assert.ok(missing.spawnError, "spawn error reported");
});

test("matrix run: separate variants, real verifier outcomes, unknown cost stays null, run trees removed", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const report = await runBenchmark(await matrixConfig(root, repo), depsFor(root, fakeHost()));
  assert.equal(report.schema, SCHEMA);
  assert.equal(report.mode, "matrix");
  assert.equal(report.ompVersion, "19.5.0");
  assert.equal(report.variants.stock.runs.length, 1);
  assert.equal(report.variants.freehand.runs.length, 1);
  const [stock] = report.variants.stock.runs;
  const [freehand] = report.variants.freehand.runs;
  assert.equal(stock.status, "unverified");
  assert.equal(freehand.status, "verified");
  assert.deepEqual(stock.workspace.changedFiles, []);
  assert.deepEqual(freehand.workspace.changedFiles, ["src/slug.mjs"]);
  assert.equal(stock.argv.includes("--no-extensions"), true);
  assert.equal(freehand.argv.includes("--no-extensions"), false);
  assert.equal(freehand.activation.presetEffective, "balanced");
  assert.equal(stock.usage.tokens.input, 1000);
  assert.equal(stock.usage.costUsd, 0.02);
  assert.equal(freehand.usage.costUsd, null);
  assert.equal(report.variants.freehand.summary.costUnknownRuns, 1);
  assert.equal(report.variants.freehand.summary.totals.costUsd, null);
  assert.equal(report.variants.stock.summary.totals.costUsd, 0.02);
  assert.equal(report.comparison.costUsd.ratioFreehandOverStock, null);
  assert.equal(report.comparison.totalTokens.ratioFreehandOverStock, 1);
  assert.equal(report.fixturePreflight[0].pristineFailedChecks, 1);
  assert.equal(report.fixturePreflight[0].fixedPassed, true);
  assert.equal(report.parity.executed.ok, true);
  assert.equal(report.guards.userConfig.unchanged, true);
  assert.equal(report.keptRunRoot, null);
  assert.equal(exitCodeFor(report), 0);
  assert.deepEqual(
    (await fs.readdir(root)).filter((name) => name.startsWith("omp-freehand-bench-")),
    [],
  );
});

test("activation: a Freehand profile that resolves another preset never runs OMP", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const host = fakeHost({ configPreset: "native" });
  const report = await runBenchmark(await matrixConfig(root, repo), depsFor(root, host));
  const [freehand] = report.variants.freehand.runs;
  assert.equal(freehand.status, "activation-failed");
  assert.match(freehand.error, /resolves Freehand preset "native", not balanced/);
  assert.equal(host.calls.filter((call) => call.args.includes("-p")).length, 1);
  assert.equal(report.variants.freehand.summary.harnessFailures, 1);
  assert.equal(exitCodeFor(report), 1);
});

test("process failures are recorded per run; cost cap is classified; the matrix continues", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const host = fakeHost({
    omp: {
      stock: { exitCode: 1, stderr: "boom: provider exploded" },
      freehand: {
        exitCode: 3,
        stderr:
          "Cost cap reached: this session spent 0.25 of its 0.25 cap (--max-cost / session.maxCost), so the next model request was not sent.",
      },
    },
  });
  const report = await runBenchmark(await matrixConfig(root, repo), depsFor(root, host));
  const [stock] = report.variants.stock.runs;
  const [freehand] = report.variants.freehand.runs;
  assert.equal(stock.ompExit.code, 1);
  assert.equal(stock.ompExit.ok, false);
  assert.equal(stock.ompExit.stopReason, null);
  assert.match(stock.ompExit.stderrTail, /boom: provider exploded/);
  assert.equal(stock.status, "unverified");
  assert.equal(freehand.ompExit.code, 3);
  assert.equal(freehand.ompExit.stopReason, "cost-cap");
  assert.equal(freehand.status, "verified");
  assert.equal(report.plan.executed, 2);
  assert.deepEqual(report.variants.freehand.summary.stopReasons, { "cost-cap": 1 });
  assert.equal(exitCodeFor(report), 0);
});

test("a runner timeout is classified and recorded as a process failure", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const report = await runBenchmark(
    await matrixConfig(root, repo),
    depsFor(root, fakeHost({ omp: { stock: { exitCode: null, timedOut: true } } })),
  );
  const [stock] = report.variants.stock.runs;
  assert.equal(stock.ompExit.timedOut, true);
  assert.equal(stock.ompExit.stopReason, "runner-timeout");
  assert.equal(stock.ompExit.ok, false);
  assert.equal(stock.status, "unverified");
});

test("a spawn error is a harness failure and no verification is attempted", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const report = await runBenchmark(
    await matrixConfig(root, repo),
    depsFor(root, fakeHost({ omp: { stock: { spawnError: "ENOENT", exitCode: null } } })),
  );
  const [stock] = report.variants.stock.runs;
  assert.equal(stock.status, "error");
  assert.match(stock.error, /ENOENT/);
  assert.equal(stock.verification.attempted, false);
  assert.equal(stock.ompExit.spawnError, "ENOENT");
  assert.equal(report.variants.stock.summary.harnessFailures, 1);
  assert.equal(exitCodeFor(report), 1);
});

test("--fail-fast stops at the first OMP failure and reports the unrun remainder", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const host = fakeHost({ omp: { stock: { exitCode: 1, stderr: "boom" } } });
  const report = await runBenchmark(
    await matrixConfig(root, repo, { repeats: 2, extra: ["--fail-fast"] }),
    depsFor(root, host),
  );
  assert.equal(report.plan.runs, 4);
  assert.equal(report.plan.executed, 1);
  assert.equal(report.plan.notRun, 3);
  assert.equal(host.calls.filter((call) => call.args.includes("-p")).length, 1);
});

test("a thrown seam error is recorded for that run; cleanup runs and the matrix continues", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const report = await runBenchmark(
    await matrixConfig(root, repo),
    depsFor(root, fakeHost({ omp: { stock: { throws: "seam exploded" } } })),
  );
  const [stock] = report.variants.stock.runs;
  assert.equal(stock.status, "error");
  assert.match(stock.error, /seam exploded/);
  assert.equal(report.variants.freehand.runs[0].status, "verified");
  assert.deepEqual(
    (await fs.readdir(root)).filter((name) => name.startsWith("omp-freehand-bench-")),
    [],
  );
});

test("--keep-runs keeps the run tree for inspection", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const kept = await runBenchmark(
    await matrixConfig(root, repo, { extra: ["--keep-runs"] }),
    depsFor(root, fakeHost()),
  );
  assert.equal(typeof kept.keptRunRoot, "string");
  const entries = await fs.readdir(kept.keptRunRoot);
  assert.ok(entries.includes("01-short-r1-stock"));
  assert.ok(entries.includes("02-short-r1-freehand"));
  const workspaceFile = await fs.readFile(
    path.join(kept.keptRunRoot, "01-short-r1-stock", "workspace", "src", "slug.mjs"),
    "utf8",
  );
  assert.match(workspaceFile, /return input\.toLowerCase\(\)\.replace\(\/\[\^a-z0-9\]\/g, '-'\);/);
});

test("the user-configuration guard flags a change made during the run", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const configFile = path.join(root, "real-home", ".omp", "agent", "config.yml");
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  await fs.writeFile(configFile, "a: 1\n");
  const host = fakeHost({ omp: { stock: { mutate: { file: configFile, content: "a: 2\n" } } } });
  const report = await runBenchmark(await matrixConfig(root, repo), depsFor(root, host));
  assert.equal(report.guards.userConfig.unchanged, false);
  assert.notEqual(
    report.guards.userConfig.before["agent/config.yml"],
    report.guards.userConfig.after["agent/config.yml"],
  );
  assert.equal(exitCodeFor(report), 1);
});

test("secrets from the environment and from OMP output never reach the report", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const secret = "sk-live-secret-value-999";
  const host = fakeHost({
    omp: { stock: { stderr: `provider rejected key ${secret}; Authorization: Bearer abcdefghijklmnopqrstuv` } },
  });
  const report = await runBenchmark(
    await matrixConfig(root, repo),
    depsFor(root, host, { env: { ...ENV, ANTHROPIC_API_KEY: secret } }),
  );
  const text = JSON.stringify(report);
  assert.doesNotMatch(text, /sk-live-secret-value-999/);
  assert.doesNotMatch(text, /abcdefghijklmnopqrstuv/);
  assert.match(report.variants.stock.runs[0].ompExit.stderrTail, /redacted/);
  assert.deepEqual(report.config.passEnvNames, []);
  assert.equal(report.guards.credentialsRecorded, false);
});

test("probe fixture is a loopback-only native models.yml with a dummy literal", () => {
  assert.equal(PROBE_MODEL, `${PROBE_PROVIDER}/${PROBE_MODEL_ID}`);
  assert.equal(PROBE_MODEL, "smoke/offline-check");
  assert.match(PROBE_MODELS_YML, /^providers:\n  smoke:/);
  assert.ok(PROBE_MODELS_YML.includes(`baseUrl: ${PROBE_BASE_URL}`));
  assert.match(PROBE_MODELS_YML, /apiKey: unused/);
  assert.match(PROBE_MODELS_YML, /api: openai-completions/);
  assert.equal(probeModelsConfigProblem(PROBE_MODELS_YML), null);
  assert.equal(assertProbeModelsConfig(PROBE_MODELS_YML), PROBE_MODELS_YML);
  assert.match(probeModelsConfigProblem(PROBE_MODELS_YML.replace("127.0.0.1", "example.com")), /loopback/);
  assert.match(
    probeModelsConfigProblem(PROBE_MODELS_YML.replace("apiKey: unused", "apiKey: sk-live-secret")),
    /dummy literal/,
  );
  assert.match(
    probeModelsConfigProblem(PROBE_MODELS_YML.replace("openai-completions", "anthropic")),
    /openai-completions/,
  );
  assert.throws(() => assertProbeModelsConfig(PROBE_MODELS_YML.replace("127.0.0.1", "example.com")), /loopback/);
});

test("writeProbeModelsConfig writes models.yml at the selected profile agent path", async (t) => {
  const root = await makeRoot(t);
  const agentDir = path.join(root, "home", ".omp", "profiles", "omp-bench", "agent");
  const written = await writeProbeModelsConfig(agentDir);
  assert.equal(written.file, path.join(agentDir, "models.yml"));
  assert.equal(await fs.readFile(written.file, "utf8"), PROBE_MODELS_YML);
  assert.match(written.sha256, /^[a-f0-9]{64}$/);
});

test("probe writes models.yml and observes the extension in the RPC catalog", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const host = fakeProbeHost();
  const env = {
    ...ENV,
    HTTP_PROXY: "http://proxy.invalid:8080",
    HTTPS_PROXY: "http://proxy.invalid:8080",
    FAKE_PROBE_KEY: "probe-secret-value-000",
  };
  const probeConfig = await resolveConfig(
    parseCli([
      "--probe",
      "--freehand-preset",
      "balanced",
      "--freehand-repo",
      repo,
      "--run-root",
      root,
      "--pass-env",
      "FAKE_PROBE_KEY",
      "--execute",
    ]),
    { realHome: path.join(root, "real-home") },
  );
  await assert.rejects(
    () =>
      resolveConfig(
        parseCli([
          "--probe",
          "--freehand-preset",
          "balanced",
          "--freehand-repo",
          repo,
          "--run-root",
          root,
          "--models-config",
          path.join(root, "models.yml"),
        ]),
        { realHome: path.join(root, "real-home") },
      ),
    /not used by --probe/,
  );
  const report = await runProbe(probeConfig, depsFor(root, host, { env }));
  assert.equal(report.mode, "probe");
  assert.equal(report.ok, true, JSON.stringify(report.variants));
  assert.equal(report.modelFixture.provider, PROBE_PROVIDER);
  assert.equal(report.modelFixture.model, PROBE_MODEL_ID);
  assert.equal(report.modelFixture.baseUrl, PROBE_BASE_URL);
  assert.equal(report.variants.stock.modelCallObserved, false);
  assert.equal(report.variants.freehand.setup.ok, true);
  assert.equal(report.variants.freehand.extension.observed, true);
  assert.equal(report.variants.freehand.extension.source, "extension");
  assert.equal(report.variants.stock.extension.observed, false);
  assert.equal(report.variants.stock.control.mode, "rpc");
  assert.equal(report.variants.freehand.control.state.success, true);
  assert.deepEqual(report.variants.freehand.control.model, { provider: PROBE_PROVIDER, id: PROBE_MODEL_ID });
  assert.equal(host.rpcCalls.length, 2);
  for (const { spec, variant, modelsText } of host.rpcCalls) {
    assert.equal(modelsText, PROBE_MODELS_YML);
    const value = (flag) => spec.args[spec.args.indexOf(flag) + 1];
    assert.equal(value("--mode"), "rpc");
    assert.equal(value("--model"), PROBE_MODEL);
    assert.equal(value("--thinking"), "off");
    assert.equal(spec.args.includes("-p"), false);
    assert.equal(spec.args.includes("--no-extensions"), variant === "stock");
    assert.equal(spec.env.FAKE_PROBE_KEY, undefined);
    assert.equal(spec.env.HTTP_PROXY, undefined);
    assert.equal(spec.env.HTTPS_PROXY, undefined);
    assert.equal(spec.env.NO_PROXY, "127.0.0.1,localhost");
  }
  assert.doesNotMatch(JSON.stringify(report), /probe-secret-value-000/);
  assert.deepEqual(
    host.calls.filter((call) => call.args.includes("-p")),
    [],
  );
});

test("probe fails without the Freehand catalog entry, on stock leakage, and on any agent turn", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const probeConfig = await resolveConfig(
    parseCli(["--probe", "--freehand-preset", "balanced", "--freehand-repo", repo, "--run-root", root, "--execute"]),
    { realHome: path.join(root, "real-home") },
  );
  const missing = await runProbe(
    probeConfig,
    depsFor(root, fakeProbeHost({ commandsFor: () => [{ name: "model", source: "builtin" }] })),
  );
  assert.equal(missing.ok, false);
  assert.match(missing.variants.freehand.reason, /Freehand extension command/);
  assert.equal(exitCodeFor(missing), 1);
  const leaked = await runProbe(
    probeConfig,
    depsFor(root, fakeProbeHost({ commandsFor: () => [{ name: "freehand", source: "extension" }] })),
  );
  assert.equal(leaked.ok, false);
  assert.match(leaked.variants.stock.reason, /stock profile exposes/);
  const called = await runProbe(probeConfig, depsFor(root, fakeProbeHost({ rpc: { modelCallObserved: true } })));
  assert.equal(called.ok, false);
  assert.match(called.variants.stock.reason, /agent turn or assistant usage/);
  const wrongModel = await runProbe(
    probeConfig,
    depsFor(
      root,
      fakeProbeHost({
        rpc: {
          stateResponse: {
            command: "get_state",
            success: true,
            error: null,
            code: null,
            model: { provider: "other", id: "model" },
          },
        },
      }),
    ),
  );
  assert.equal(wrongModel.ok, false);
  assert.match(wrongModel.variants.stock.reason, /active model other\/model is not smoke\/offline-check/);
});
test("RPC probe client waits for ready, requests catalog and state, and closes after both", async (t) => {
  const root = await makeRoot(t);
  const script = path.join(root, "fake-rpc.mjs");
  await fs.writeFile(
    script,
    [
      "const commands = [{ name: 'freehand', source: 'extension' }];",
      "process.stdout.write(JSON.stringify({ type: 'ready', protocolVersion: 1 }) + '\\n');",
      "process.stdout.write(JSON.stringify({ type: 'available_commands_update', commands }) + '\\n');",
      'let buffer = "";',
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buffer += chunk;",
      "  for (;;) {",
      "    const index = buffer.indexOf('\\n');",
      "    if (index < 0) break;",
      "    const line = buffer.slice(0, index);",
      "    buffer = buffer.slice(index + 1);",
      "    if (line.trim() === '') continue;",
      "    const frame = JSON.parse(line);",
      "    if (frame.type === 'get_available_commands') {",
      "      process.stdout.write(JSON.stringify({ type: 'response', id: frame.id, command: 'get_available_commands', success: true, data: { commands } }) + '\\n');",
      "    } else if (frame.type === 'get_state') {",
      "      process.stdout.write(JSON.stringify({ type: 'response', id: frame.id, command: 'get_state', success: true, data: { model: { provider: 'smoke', id: 'offline-check' } } }) + '\\n');",
      "    }",
      "  }",
      "});",
      "process.stdin.on('end', () => { process.exitCode = 0; });",
    ].join("\n"),
  );
  const stdoutPath = path.join(root, "rpc.out");
  const stderrPath = path.join(root, "rpc.err");
  const result = await rpcProbeSession({
    command: process.execPath,
    args: [script],
    cwd: root,
    env: ENV,
    timeoutMs: 10000,
    stdoutPath,
    stderrPath,
  });
  assert.equal(result.ready, true);
  assert.equal(result.protocolVersion, 1);
  assert.equal(result.commandResponse.success, true);
  assert.deepEqual(result.stateResponse.model, { provider: PROBE_PROVIDER, id: PROBE_MODEL_ID });
  assert.deepEqual(
    result.commands.map((command) => command.name),
    ["freehand"],
  );
  assert.equal(result.modelCallObserved, false);
  assert.equal(result.exitCode, 0);
  const frames = (await fs.readFile(stdoutPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(frames.some((frame) => frame.type === "response" && frame.id === "probe-commands"));
  assert.ok(frames.some((frame) => frame.type === "response" && frame.id === "probe-commands-state"));
});

test("main: usage errors exit 2, plan preview lists the probe, and --execute writes the report file", async (t) => {
  const root = await makeRoot(t);
  const repo = await makeFakeRepo(root);
  const quiet = { stdout: () => {}, stderr: () => {} };
  assert.equal(await main(["--model", "provider/m", "--freehand-repo", repo], quiet), 2);
  assert.equal(await main(["--bogus"], quiet), 2);
  assert.equal(await main(["--model"], quiet), 2);
  assert.match(USAGE, /--execute/);
  const preview = [];
  assert.equal(
    await main(["--probe", "--freehand-preset", "balanced", "--freehand-repo", repo, "--run-root", root], {
      stdout: (text) => preview.push(text),
      stderr: () => {},
      runProcess: async () => {
        throw new Error("probe preview must not spawn");
      },
    }),
    0,
  );
  const probePlan = JSON.parse(preview.join(""));
  assert.equal(probePlan.mode, "probe-plan");
  assert.equal(probePlan.modelFixture.baseUrl, PROBE_BASE_URL);
  const freehandPlan = probePlan.steps.find((step) => step.variant === "freehand");
  assert.equal(freehandPlan.rpc.args[freehandPlan.rpc.args.indexOf("--mode") + 1], "rpc");
  assert.equal(freehandPlan.rpc.request.type, "get_available_commands");
  assert.match(freehandPlan.rpc.expect, /freehand/);
  const outFile = path.join(root, "out", "report.json");
  const code = await main(
    [
      "--model",
      "provider/model-x",
      "--effort",
      "low",
      "--max-time",
      "300",
      "--max-cost",
      "0.25",
      "--freehand-preset",
      "balanced",
      "--freehand-repo",
      repo,
      "--run-root",
      root,
      "--fixtures",
      "short",
      "--repeats",
      "1",
      "--execute",
      "--out",
      outFile,
    ],
    {
      ...quiet,
      runProcess: fakeHost().runProcess,
      now: () => FIXED_NOW,
      log: () => {},
      tmpRoot: root,
      env: ENV,
      realHome: path.join(root, "real-home"),
    },
  );
  assert.equal(code, 0);
  const report = JSON.parse(await fs.readFile(outFile, "utf8"));
  assert.equal(report.schema, SCHEMA);
  assert.equal(report.variants.freehand.runs[0].status, "verified");
});

test("tree hashing matches the fixture manifest and detects edits, additions and deletions", async (t) => {
  const root = await makeRoot(t);
  const fixture = buildFixture("long");
  await materializeFixture(fixture, root);
  const before = await hashTree(root);
  assert.equal(before.manifestSha256, fixture.manifestSha256);
  await fs.writeFile(path.join(root, "src", "mod-0.mjs"), "changed\n");
  await fs.writeFile(path.join(root, "src", "extra.mjs"), "new\n");
  await fs.rm(path.join(root, "src", "mod-1.mjs"));
  const after = await hashTree(root);
  assert.deepEqual(changedFiles(before.digests, after.digests), ["src/extra.mjs", "src/mod-0.mjs", "src/mod-1.mjs"]);
});
