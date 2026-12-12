import assert from "node:assert/strict";
import test from "node:test";
import { runFreehand, runOmpWith } from "../scripts/freehand.mjs";
import { entryPointMatches } from "../scripts/lib.mjs";

function host({
  installed = true,
  enabled = true,
  preset,
  projectPreset,
  projectDisabled = false,
  brokenSettings = false,
} = {}) {
  let calls = 0;
  const settings = preset === undefined ? {} : { preset };
  const run = async ([first, ...args]) => {
    calls++;
    const scope = first === "--profile" ? args.shift() : "default";
    if (first === "--profile") assert.equal(args.shift(), "plugin");
    else assert.equal(first, "plugin");
    assert.equal(scope, "work", "every native call must target the requested profile");
    const [action, verb, name, key, value] = args;
    if (action === "list")
      return JSON.stringify({
        npm: installed ? [{ name: "omp-freehand", version: "0.40.1", enabled: enabled && !projectDisabled }] : [],
      });
    if (action === "config") {
      assert.equal(name, "omp-freehand");
      if (verb === "set") {
        settings[key] = value;
        return "";
      }
      assert.equal(verb, "list");
      if (brokenSettings) throw Error("cannot read settings");
      return JSON.stringify({
        settings: projectPreset ? { ...settings, preset: projectPreset } : settings,
        schema: { preset: { default: "inherit" }, agents: { default: "main" } },
      });
    }
    assert.equal(verb, "omp-freehand");
    enabled = action === "enable";
    return "";
  };
  return {
    get calls() {
      return calls;
    },
    async invoke(...args) {
      const messages = [],
        errors = [];
      const code = await runFreehand(["--profile", "work", ...args], run, {
        log: (x) => messages.push(x),
        error: (x) => errors.push(x),
      });
      return { code, text: messages.join("\n"), error: errors.join("\n") };
    },
  };
}

test("invalid inputs never run native OMP or write settings", async () => {
  const unexpected = () => assert.fail("invalid argument reached OMP");
  const output = { log: () => {}, error: () => {} };
  for (const args of [
    ["preset", "not-a-preset"],
    ["preset"],
    ["disable", "other-plugin"],
    ["--profile", "../work", "disable"],
    ["--profile=-x", "disable"],
    ["--profile", "nul", "enable"],
    ["--profile", "work", "--profile", "home", "enable"],
  ]) {
    assert.equal(await runFreehand(args, unexpected, output), 2, args.join(" "));
  }
});

test("status describes an unconfigured install with defaults, not a live session", async () => {
  const result = await host().invoke("status");
  assert.equal(result.code, 0);
  const status = JSON.parse(result.text);
  assert.equal(status.profile, "work");
  assert.equal(status.enabled, true);
  assert.equal(status.settings.preset, "inherit");
  assert.equal(status.settings.agents, "main");
  assert.equal(status.liveSession, "not inspected");
});

test("status can distinguish not installed from settings unreadable", async () => {
  const absent = host({ installed: false });
  const result = await absent.invoke("status");
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.text).installed, false);
  assert.equal(absent.calls, 1);
  const broken = await host({ enabled: false, brokenSettings: true }).invoke("status");
  assert.equal(broken.code, 1);
  assert.deepEqual(JSON.parse(broken.text).settings, null);
  assert.match(broken.text, /cannot read settings/);
});

test("save, disable and re-enable work outside a session without losing the preset", async () => {
  const h = host();
  assert.equal((await h.invoke("preset", "native")).code, 0);
  const disabled = await h.invoke("disable");
  assert.equal(disabled.code, 0);
  assert.match(disabled.text, /restart OMP/i);
  let status = JSON.parse((await h.invoke("status")).text);
  assert.deepEqual([status.enabled, status.settings.preset], [false, "native"]);
  assert.equal((await h.invoke("enable")).code, 0);
  status = JSON.parse((await h.invoke("status")).text);
  assert.deepEqual([status.enabled, status.settings.preset], [true, "native"]);
});

test("the CLI reports project masking rather than claiming the write took effect here", async () => {
  const h = host({ projectPreset: "stock", projectDisabled: true });
  const preset = await h.invoke("preset", "freehand");
  assert.equal(preset.code, 1);
  assert.match(preset.error, /saved default preset freehand.*resolves stock/i);
  const enable = await h.invoke("enable");
  assert.equal(enable.code, 1);
  assert.match(enable.error, /check project overrides/i);
});

test("native failure leaves no success message and prints an independent bypass", async () => {
  const messages = [],
    errors = [];
  const result = await runFreehand(
    ["disable"],
    async () => {
      throw new Error("native manager failed");
    },
    { log: (x) => messages.push(x), error: (x) => errors.push(x) },
  );
  assert.equal(result, 1);
  assert.deepEqual(messages, []);
  assert.match(errors.join("\n"), /native manager failed[\s\S]*omp --no-extensions/i);
});
test("a Windows .cmd shim refusal (EINVAL) retries through the shell; other failures do not", async () => {
  const calls = [];
  const shimFailingExec = async (command, args, opts) => {
    calls.push(opts);
    if (!opts.shell) throw Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
    return { stdout: "ok" };
  };
  assert.equal(await runOmpWith(shimFailingExec, ["plugin", "list"], "win32"), "ok");
  assert.equal(calls[0].shell, undefined);
  assert.equal(calls[1].shell, true);
  await assert.rejects(() => runOmpWith(shimFailingExec, ["plugin", "list"], "darwin"), /EINVAL/);
  const missingExec = async () => {
    throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  };
  await assert.rejects(() => runOmpWith(missingExec, ["plugin", "list"], "win32"), /ENOENT/);
});

test("entry-point matching resolves symlinks on both sides", async (t) => {
  const { fileURLToPath } = await import("node:url");
  const self = new URL("../scripts/freehand.mjs", import.meta.url);
  assert.equal(entryPointMatches(fileURLToPath(new URL(".", import.meta.url)), self), false);
  assert.equal(entryPointMatches(fileURLToPath(self), self), true);
  const checkSelf = new URL("../scripts/check-omp-result.mjs", import.meta.url);
  assert.equal(entryPointMatches(fileURLToPath(checkSelf), checkSelf), true);
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-entry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const link = path.join(dir, "freehand.mjs");
  try {
    fs.symlinkSync(fileURLToPath(self), link);
  } catch {
    return; // Symlink creation can need privilege (Windows); the direct checks above still ran.
  }
  assert.equal(entryPointMatches(link, self), true);
});
