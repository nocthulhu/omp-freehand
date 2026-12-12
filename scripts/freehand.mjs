#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { entryPointMatches } from "./lib.mjs";

const plugin = "omp-freehand";
const exec = promisify(execFile);
const restart = "Restart OMP to apply this change. This does not change running sessions or delete saved edits.";
const bypass = "For a one-off launch without discovered extensions: omp --no-extensions (omit explicit -e paths).";
const manifest = new URL("../package.json", import.meta.url);

export async function runOmpWith(execFn, args, platform = process.platform) {
  const opts = { windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 };
  try {
    return (await execFn("omp", args, opts)).stdout;
  } catch (error) {
    // Node refuses to launch a Windows .cmd/.bat shim without a shell (EINVAL).
    // Args here are internally built and validated, so the shell retry is safe.
    if (platform !== "win32" || error?.code !== "EINVAL") throw error;
    return (await execFn("omp", args, { ...opts, shell: true })).stdout;
  }
}

async function runOmp(args) {
  return runOmpWith(exec, args);
}

function parseArgs(argv) {
  let profile;
  const command = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      if (profile !== undefined) throw new Error("Specify --profile only once.");
      profile = arg === "--profile" ? argv[++i] : arg.slice("--profile=".length);
      if (
        !profile ||
        !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) ||
        profile.endsWith(".") ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(profile)
      ) {
        throw new Error("Invalid --profile name. Use an OMP profile name such as work.");
      }
    } else command.push(arg);
  }
  if (command.length === 1 && ["-h", "--help"].includes(command[0])) command[0] = "help";
  const [action = "status", value] = command;
  const arity = action === "preset" ? 2 : 1;
  if (
    !["status", "preset", "disable", "enable", "help"].includes(action) ||
    (command.length !== 0 && command.length !== arity)
  ) {
    throw new Error("Use status, preset <name>, disable, enable, or help.");
  }
  return { profile, action, value };
}

// The native CLI merges the current project's overrides. Missing saved fields use its schema defaults.
function settingsValue(config, key) {
  return config.settings[key] ?? config.schema?.[key]?.default ?? null;
}

export async function runFreehand(argv, run = runOmp, output = console) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    output.error(error.message);
    return 2;
  }
  const { profile, action, value } = parsed;
  const prefix = profile === undefined ? [] : ["--profile", profile];
  const native = (...args) => run([...prefix, "plugin", ...args]);
  const list = async () => {
    const data = JSON.parse(await native("list", "--json"));
    if (!Array.isArray(data?.npm)) throw new Error("OMP returned an unreadable managed plugin list.");
    return data.npm.find((entry) => entry.name === plugin);
  };
  const config = async () => {
    const data = JSON.parse(await native("config", "list", plugin, "--json"));
    if (!data?.settings || typeof data.settings !== "object" || Array.isArray(data.settings))
      throw new Error("OMP returned unreadable plugin settings.");
    return data;
  };
  try {
    if (action === "help" || action === "preset") {
      const names = JSON.parse(await readFile(manifest, "utf8")).omp.settings.preset.values;
      if (action === "help") {
        output.log(
          `Usage: node scripts/freehand.mjs [--profile NAME] status|preset <name>|disable|enable\n\nstatus: inspect the managed plugin and saved settings resolved in this directory (no live session).\npreset: save a default (${names.join(", ")}). Agent, model and project rules still apply.\ndisable / enable: change the managed plugin for the next launch. Does not affect a standalone copy.\n\n${bypass}`,
        );
        return 0;
      }
      if (!names.includes(value)) {
        output.error(`Unknown built-in preset: ${value}. Choose ${names.join(", ")}.`);
        return 2;
      }
    }
    if (action === "status") {
      const entry = await list();
      const report = {
        directory: process.cwd(),
        profile: (profile ?? process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim() || "default",
        installed: !!entry,
        enabled: entry?.enabled ?? null,
        version: entry?.version ?? null,
        settings: null,
        liveSession: "not inspected",
      };
      if (entry) {
        try {
          const saved = await config();
          report.settings = Object.fromEntries(
            ["preset", "agents", "models", "customPresets"].map((key) => [key, settingsValue(saved, key)]),
          );
        } catch (error) {
          report.settingsError = nativeError(error);
          output.log(JSON.stringify(report));
          return 1;
        }
      }
      output.log(JSON.stringify(report));
      return 0;
    }
    if (action === "preset") {
      await native("config", "set", plugin, "preset", value);
      let effective;
      try {
        effective = settingsValue(await config(), "preset");
      } catch (error) {
        output.error(`Saved default preset ${value}, but could not verify it: ${nativeError(error)}\n${restart}`);
        return 1;
      }
      if (effective !== value) {
        output.error(
          `Saved default preset ${value}, but this directory resolves ${effective ?? "an unknown preset"}. Check project overrides.\n${restart}`,
        );
        return 1;
      }
      output.log(`Saved default preset ${value}. Agent and model rules can still win. ${restart}`);
      return 0;
    }
    await native(action, plugin);
    let entry;
    try {
      entry = await list();
    } catch (error) {
      output.error(`OMP accepted ${action}, but could not verify it: ${nativeError(error)}\n${restart}`);
      return 1;
    }
    if (entry?.enabled !== (action === "enable")) {
      output.error(
        `OMP accepted ${action}, but Freehand is ${entry ? "not in the requested state" : "not listed"} in this directory. Check project overrides.\n${restart}`,
      );
      return 1;
    }
    output.log(`Managed Freehand plugin ${action}d. ${restart}`);
    return 0;
  } catch (error) {
    output.error(`${nativeError(error)}\n${bypass}`);
    return 1;
  }
}

function nativeError(error) {
  if (error.code === "ENOENT" && error.path === "omp") return "OMP executable not found on PATH.";
  if (error.killed) return "OMP did not finish in time; its state was not verified.";
  return error.stderr?.trim() || error.message;
}

if (process.argv[1] && entryPointMatches(process.argv[1], import.meta.url)) {
  process.exitCode = await runFreehand(process.argv.slice(2));
}
