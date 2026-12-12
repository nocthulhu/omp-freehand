// Explicit, preview-first legacy preference migration. No credential/grant migration.
// All native persistent writes (only with --apply) go through the host CLI.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { readProfile } from "../src/common.ts";
import { PLUGIN_NAME, validateNativePreferences } from "../src/settings.ts";
import { parseJsonBom } from "../src/fs-utils.ts";
const args = process.argv.slice(2);
const get = (k) => {
  const i = args.indexOf(k);
  return i < 0 ? null : (args[i + 1] ?? null);
};
const file = get("--profile-file");
if (!file) {
  console.error(
    "Usage: node --experimental-strip-types scripts/migrate-profile.mjs --profile-file <absolute path> [--apply] [--omp <exe>]",
  );
  process.exit(2);
}
if (!path.isAbsolute(file)) {
  console.error("Supply an explicit absolute legacy profile path.");
  process.exit(2);
}
const p = readProfile(file);
if (!p) {
  console.error("Profile not found. No changes.");
  process.exit(1);
}
if (p.onlyModel || p.modelProfiles?.length) {
  console.log(
    JSON.stringify(
      {
        status: "legacy-model-bindings-preserved",
        path: file,
        reason:
          "Native plugin preferences are not an exact-model profile collection. Flattening would alter scope. Keep the legacy file (automatically read as the legacy profile); set optional common preferences in /settings only if desired.",
        writes: 0,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}
const candidates = {
  promptMode: p.promptMode,
  skillMode: p.skillMode,
  memoryMode: p.memoryMode,
  telemetry: p.autoTelemetry ? "auto" : "manual",
  ...(p.profile === "custom" ? {} : { toolProfile: p.profile === "context" ? "native" : p.profile }),
};
const checked = validateNativePreferences(candidates);
if (checked.ignored.length) throw Error("Unexpected legacy preferences");
const values = checked.preferences;
const commands = Object.entries(values).map(([k, v]) => ["plugin", "config", "set", PLUGIN_NAME, k, String(v)]);
if (!args.includes("--apply")) {
  console.log(
    JSON.stringify(
      {
        status: "preview",
        path: file,
        commands: commands.map((a) => ["omp", ...a]),
        note: "Review native settings first. Existing native explicit values are skipped by --apply. The legacy file and exact-model effort grant stay unchanged. No writes.",
      },
      null,
      2,
    ),
  );
  process.exit(0);
}
const omp = get("--omp") ?? "omp";
const cli = (a) => {
  let r = spawnSync(omp, a, {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: 15000,
    maxBuffer: 256 * 1024,
  });
  if (process.platform === "win32" && r.error?.code === "EINVAL")
    r = spawnSync(omp, a, { encoding: "utf8", windowsHide: true, shell: true, timeout: 15000, maxBuffer: 256 * 1024 });
  return r;
};
const current = cli(["plugin", "config", "list", PLUGIN_NAME, "--json"]);
if (current.error || current.status !== 0)
  throw Error("Cannot read native settings; no writes performed. Pass --omp <absolute native executable> if needed.");
let native;
try {
  native = parseJsonBom(current.stdout);
} catch {
  throw Error("Unexpected native CLI JSON; no writes performed.");
}
if (
  !native.settings ||
  typeof native.settings !== "object" ||
  Array.isArray(native.settings) ||
  native.schema?.preset?.type !== "enum" ||
  native.schema?.telemetry?.type !== "enum"
)
  throw Error("Native plugin schema mismatch; no writes performed.");
const written = [],
  skipped = [];
for (const [key, value] of Object.entries(values)) {
  if (Object.prototype.hasOwnProperty.call(native.settings, key) && native.settings[key] !== undefined) {
    skipped.push(key);
    continue;
  }
  const r = cli(["plugin", "config", "set", PLUGIN_NAME, key, String(value)]);
  if (r.error || r.status !== 0) {
    console.error(
      JSON.stringify(
        {
          status: "partial-or-failed",
          written,
          failed: key,
          skipped,
          note: "Stopped. Native CLI writes are not transactional. Review with omp plugin config list omp-freehand; legacy file untouched.",
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }
  written.push(key);
}
console.log(
  JSON.stringify(
    {
      status: "applied",
      written,
      skipped,
      note: "Legacy profile/grant kept. Restart or /freehand settings reload. Native project overrides may take precedence.",
    },
    null,
    2,
  ),
);
