import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import freehand from "../src/core.ts";
import { createSettingsWorkspaceComponent, openSettingsWorkspace } from "../src/settings-workspace.ts";
import { visibleTextWidth } from "../src/config-editor.ts";
import { SETTING_DOCS } from "../src/setting-docs.ts";
import { getTargetConfig, parseCustomPresets } from "../src/settings.ts";

const KEY = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  tab: "\t",
  backtab: "\x1b[Z",
  backtabCsi: "\x1b[1;2Z",
  enter: "\r",
  esc: "\x1b",
  backspace: "\x7f",
  end: "\x1b[F",
  pgdn: "\x1b[6~",
};

const plainTheme = { fg: (_color, text) => text, bold: (text) => text };
const emptyTargets = () => JSON.stringify({ model: {}, role: {} });
const targetConfigs = (model = {}, role = {}) => JSON.stringify({ model, role });

function mountWorkspace(overrides = {}, { columns = 132, rows = 36, currentModel = "test/model" } = {}) {
  const base = {
    snapshot: {
      status: "native",
      preferences: {
        agents: "main",
        models: "",
        customPresets: "quick=balanced+compaction:native",
        targetConfigs: targetConfigs({ "test/saved-unlisted": "guided" }),
      },
      ignored: [],
    },
    inventory: {
      roles: ["main", "task", "scout"],
      models: ["test/model", "test/alt", "bare-unqualified"],
      roleModels: {},
    },
    active: { preset: "freehand", source: "agent", rule: "main" },
    liveAgents: null,
    liveModels: null,
    explain:
      "Line 1: Active preset freehand\nLine 2: Tools bash+coordination\nLine 3: Compaction last-resort\nLine 4: End of explanation",
  };
  const options = {
    ...base,
    ...overrides,
    snapshot: {
      ...base.snapshot,
      ...overrides.snapshot,
      preferences: { ...base.snapshot.preferences, ...overrides.snapshot?.preferences },
      ignored: overrides.snapshot?.ignored ?? base.snapshot.ignored,
    },
    inventory: { ...base.inventory, ...overrides.inventory },
  };
  let size = { columns, rows };
  let renders = 0;
  let result;
  const host = {
    size: () => size,
    requestRender: () => {
      renders++;
    },
  };
  const component = createSettingsWorkspaceComponent(options, currentModel, host, plainTheme, (action) => {
    result = action;
  });
  return {
    component,
    frame: (width = size.columns) => component.render(width),
    press: (...keys) => {
      for (const key of keys) component.handleInput(key);
    },
    resize: (nextColumns, nextRows) => {
      size = { columns: nextColumns, rows: nextRows };
    },
    get result() {
      return result;
    },
    get renders() {
      return renders;
    },
  };
}

function customDriver(columns = 120, rows = 34) {
  const driver = { component: undefined, result: undefined };
  driver.ready = new Promise((resolve) => {
    driver.opened = resolve;
  });
  driver.custom = (factory) =>
    new Promise((resolve) => {
      driver.component = factory(
        { size: () => ({ columns, rows }), requestRender: () => {} },
        plainTheme,
        {},
        (action) => {
          driver.result = action;
          resolve(action);
        },
      );
      driver.opened(driver.component);
    });
  driver.press = (...keys) => {
    for (const key of keys) driver.component.handleInput(key);
  };
  driver.frame = () => driver.component.render(columns);
  return driver;
}

function assertWidth(lines, width, label) {
  for (const line of lines) {
    assert.ok(visibleTextWidth(line) <= width, `${label} line exceeded ${width}: ${line}`);
  }
}

async function coreHost(t, opt = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-ws-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const zNode = {
    optional() {
      return this;
    },
  };
  const z = new Proxy({}, { get: () => () => zNode });
  const model = opt.model ?? { provider: "test", id: "model", api: "anthropic-messages" };
  let config = { ...(opt.config ?? {}) };
  let selection = ["bash", "read", "grep", "task", "write", "edit"];
  const events = {},
    commands = {},
    tools = {},
    notifications = [],
    dialogs = [],
    writes = [],
    queue = [],
    confirmQueue = [];
  const ctx = {
    agent: opt.agent ?? { kind: "main" },
    cwd: dir,
    model: { ...model },
    hasUI: true,
    waitForIdle: async () => {},
    skills: [],
    getContextUsage: () => ({ tokens: 1000, contextWindow: 100000 }),
    models: { list: () => [model], current: () => model },
    sessionManager: {
      getSessionId: () => opt.sessionId ?? "root",
      getBranch: () => [],
      getUsageStatistics: () => ({
        cost: 0,
        subagentCost: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
      }),
    },
    ui: {
      notify: (x, type) => notifications.push({ x, type }),
      setStatus: () => {},
      setWidget: () => {},
      select: async (title, options) => {
        dialogs.push({ kind: "select", title, options });
        const item = queue.shift();
        return typeof item === "function" ? item(options, title) : item;
      },
      confirm: async (title, message) => {
        dialogs.push({ kind: "confirm", title, message });
        return confirmQueue.shift() ?? false;
      },
      input: async (title, placeholder) => {
        dialogs.push({ kind: "input", title, placeholder });
        return queue.shift();
      },
      ...(opt.custom !== undefined ? { custom: opt.custom } : {}),
    },
  };
  const pi = {
    zod: z,
    on: (name, fn) => {
      events[name] = fn;
    },
    registerTool: (definition) => {
      tools[definition.name] = definition;
    },
    registerCommand: (name, definition) => {
      commands[name] = definition;
    },
    getActiveTools: () => selection.slice(),
    getAllTools: () => [...new Set([...selection, ...Object.keys(tools)])].map((name) => ({ name })),
    setActiveTools: async (names) => {
      selection = names.slice();
    },
    getThinkingLevel: () => "high",
    setThinkingLevel: () => {},
    appendEntry: async () => {},
  };
  const readSettings = opt.readSettings ?? (async () => ({ ...config }));
  const writeSetting =
    opt.writeSetting ??
    (async (_name, _cwd, key, value) => {
      writes.push({ key, value });
      config = { ...config, [key]: value };
    });
  const host = opt.host ?? {
    routingInventory: async () => ({
      roles: ["default", "task", "scout"],
      roleModels: { default: "test/model", task: "test/other" },
      models: ["test/model", "test/other"],
    }),
    matchedRoles: (_ctx, roles) => (roles.includes("default") ? ["default"] : []),
  };
  freehand(pi, {
    readSettings,
    writeSetting,
    host,
  });
  await events.session_start({}, ctx);
  t.after(async () => {
    try {
      await events.session_shutdown?.({}, ctx);
    } catch {}
  });
  return {
    ctx,
    notifications,
    dialogs,
    writes,
    queue,
    confirmQueue,
    get config() {
      return config;
    },
    setConfig: (next) => {
      config = next;
    },
    run: async (command) => {
      await commands.freehand.handler(command, ctx);
      return notifications.at(-1)?.x ?? "";
    },
  };
}

// ---- Unified tabs, headers, navigation, viewport and sanitized output ----

test("four tabs, persistent target/session headers, Tab/backtab, digits 1–4, and Esc cancellation", () => {
  const ws = mountWorkspace();
  const allTabs = ["1 Targets", "2 Presets", "3 Config", "4 Advanced"];
  const assertHeaders = (expectedTab) => {
    const text = ws.frame().join("\n");
    let previous = -1;
    for (const label of allTabs) {
      const index = text.indexOf(label);
      assert.ok(index > previous, `tab ${label} is missing or out of order`);
      previous = index;
    }
    assert.ok(text.includes(`[${expectedTab}]`), `expected active tab ${expectedTab}`);
    assert.ok(text.includes("Selected: Role default"));
    assert.ok(text.includes("Active session: freehand via agent (main)"));
  };
  assertHeaders("1 Targets");

  ws.press(KEY.tab);
  assertHeaders("2 Presets");
  ws.press("1");
  assertHeaders("1 Targets");
  ws.press(KEY.backtab);
  assertHeaders("4 Advanced");
  ws.press(KEY.backtabCsi);
  assertHeaders("3 Config");
  ws.press("1");
  assertHeaders("1 Targets");
  ws.press("2");
  assertHeaders("2 Presets");
  ws.press("3");
  assertHeaders("3 Config");
  ws.press("4");
  assertHeaders("4 Advanced");
  ws.press(KEY.tab);
  assertHeaders("1 Targets");

  ws.press(KEY.esc);
  assert.deepEqual(ws.result, { kind: "cancel" });

  for (const initialTab of ["targets", "presets", "config", "advanced"]) {
    const entry = mountWorkspace({ initialTab });
    const text = entry.frame().join("\n");
    assert.ok(text.includes("Selected: Role default"), `${initialTab} starts on the default OMP role`);
    if (initialTab === "targets") assert.ok(text.includes("Scope: [Roles] / Models"));
  }
});
test("wide, narrow, and compact viewports stay within width and expose the expected detail flow", () => {
  const ws = mountWorkspace();
  ws.press("m", KEY.enter, "1");
  const wide = ws.frame(120);
  assert.ok(
    wide.some((line) => line.includes("│")),
    "wide viewport uses a two-pane split",
  );
  assertWidth(wide, 120, "wide");

  ws.resize(64, 20);
  const narrow = ws.frame(64);
  assert.ok(!narrow.some((line) => line.includes("│")), "narrow viewport uses one pane");
  assertWidth(narrow, 64, "narrow");
  ws.press("?");
  const detail = ws.frame(64);
  assert.ok(
    detail.some((line) => line.includes("Model · test/model")),
    "? opens the scrollable detail view",
  );
  assertWidth(detail, 64, "narrow detail");
  ws.press(KEY.esc);
  assert.equal(ws.result, undefined);
  const manyBare = Array.from({ length: 24 }, (_, index) => `bare-${String(index).padStart(2, "0")}`);
  const scroll = mountWorkspace({ inventory: { models: manyBare } }, { columns: 64, rows: 16 });
  scroll.press("m", KEY.end, "?");
  assert.ok(scroll.frame(64).join("\n").includes("bare-00"));
  scroll.press(KEY.pgdn, KEY.pgdn);
  const scrolled = scroll.frame(64);
  assert.ok(scrolled.join("\n").includes("bare-23"), "narrow ? detail scrolls to later content");
  assertWidth(scrolled, 64, "narrow scrolled detail");

  ws.resize(36, 10);
  const compact = ws.frame(36);
  assert.ok(
    compact.some((line) => line.includes("Resize terminal")),
    "compact view requests a resize",
  );
  assertWidth(compact, 36, "compact");
  ws.press(KEY.enter, "4", "/");
  assert.equal(ws.result, undefined, "non-Esc keys are ignored below the minimum size");
  ws.press(KEY.esc);
  assert.deepEqual(ws.result, { kind: "cancel" });
});

test("bracketed paste is ignored outside search; search accepts isolated paste in Models and Roles; unsafe text is stripped", () => {
  const unsafeExplain = "Safe line\nInjected \x1b[31mRED\x1b[0m\x07 text\tmore";
  const ws = mountWorkspace({
    inventory: { models: ["test/model", "test/alpha\x1b[31m\x07-clean", "test/beta-2"] },
    explain: unsafeExplain,
  });
  ws.press("\x1b[200~4rxd/\x1b[201~");
  assert.ok(ws.frame().join("\n").includes("[1 Targets]"), "browse paste cannot trigger tab or preset shortcuts");
  assert.equal(ws.result, undefined);

  ws.press("m", "/");
  ws.press("\x1b[200~beta-2\x1b[201~");
  const modelSearch = ws.frame().join("\n");
  assert.ok(modelSearch.includes("Query: beta-2"));
  assert.ok(modelSearch.includes("test/beta-2"));
  ws.press(KEY.enter);
  assert.ok(ws.frame().join("\n").includes("test/beta-2"));
  ws.press(KEY.enter);
  assert.ok(ws.frame().join("\n").includes("Selected: Model test/beta-2"));

  const roleSearch = mountWorkspace({ inventory: { roles: ["main", "scout", "task"] } });
  roleSearch.press("r", "/", "\x1b[200~scout\x1b[201~");
  const roleText = roleSearch.frame().join("\n");
  assert.ok(roleText.includes("Query: scout"));
  assert.ok(roleText.includes("scout"));
  roleSearch.press(KEY.enter);
  assert.ok(roleSearch.frame().join("\n").includes("scout"));

  const advanced = mountWorkspace({ initialTab: "advanced", explain: unsafeExplain });
  advanced.press(KEY.enter);
  const sanitized = advanced.frame().join("\n");
  for (const line of advanced.frame())
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(line), "rendered details contain no ANSI/control characters");
  assert.ok(
    sanitized.includes("Injected [31mRED[0m text  more"),
    "unsafe control bytes are removed without losing adjacent text",
  );
  assertWidth(advanced.frame(), 132, "sanitized detail");
});

// ---- 1 Targets: onboarding, scope, ordering, badges, warnings and search ----

test("Targets onboarding appears only when no model or role configs exist", () => {
  const empty = mountWorkspace({ snapshot: { preferences: { targetConfigs: emptyTargets() } } });
  assert.ok(empty.frame().join("\n").includes("No configs assigned yet"));
  assert.ok(
    empty.frame().join("\n").includes("Models and Agents rules still apply, then stock OMP"),
    "onboarding names the routing fallback before stock OMP",
  );
  const configured = mountWorkspace();
  assert.ok(!configured.frame().join("\n").includes("No configs assigned yet"));
});

test("Roles are the initial target scope; Models and Roles shortcuts preserve ordering and badges", () => {
  const ws = mountWorkspace({
    snapshot: { preferences: { targetConfigs: targetConfigs({ "test/unlisted": "guided" }, { orphan: "guided" }) } },
    inventory: { models: ["test/discovered", "test/model", "bare-id"], roles: ["scout", "task"] },
  });
  let frame = ws.frame().join("\n");
  assert.ok(frame.includes("Scope: [Roles] / Models"));
  assert.ok(frame.includes("r Roles · m Models"));
  assert.ok(frame.includes("Selected: Role default"));
  const defaultRole = frame.indexOf("▸ default [routing]");
  const unlistedRole = frame.indexOf("orphan [Guided OMP] [unlisted]");
  const discoveredRole = frame.indexOf("scout [routing]");
  assert.ok(
    defaultRole >= 0 && unlistedRole > defaultRole && discoveredRole > unlistedRole,
    "default role precedes configured-unlisted and discovered roles",
  );
  assert.ok(!frame.includes("default [routing] [default]"), "default role has no redundant default badge");
  ws.press("?");
  assert.ok(
    ws.frame().join("\n").includes("Default is OMP's default model role"),
    "details explain the default OMP role",
  );
  ws.press(KEY.esc);

  ws.press("m");
  frame = ws.frame().join("\n");
  assert.ok(frame.includes("Scope: Roles / [Models]"));
  const current = frame.indexOf("test/model [routing]");
  const unlisted = frame.indexOf("test/unlisted [Guided OMP]");
  const discovered = frame.indexOf("test/discovered [routing]");
  assert.ok(
    current >= 0 && unlisted > current && discovered > unlisted,
    "current model precedes configured-unlisted and discovered models",
  );
  assert.ok(frame.includes("[unlisted]"));

  ws.press(KEY.right);
  assert.ok(ws.frame().join("\n").includes("Scope: [Roles] / Models"));
  ws.press(KEY.left);
  assert.ok(ws.frame().join("\n").includes("Scope: Roles / [Models]"));
  ws.press(" ");
  assert.ok(ws.frame().join("\n").includes("Scope: [Roles] / Models"));
  ws.press("r");
  assert.ok(ws.frame().join("\n").includes("Scope: [Roles] / Models"));
  ws.press("m");
  assert.ok(ws.frame().join("\n").includes("Scope: Roles / [Models]"));
});

test("wide target pane adapts to long labels and badges with a stable bounded divider", () => {
  const longRole = `plugin-${"operations-".repeat(3)}role-id`;
  const cappedRole = `extension-${"segment-".repeat(5)}role`;
  const ws = mountWorkspace(
    {
      snapshot: { preferences: { targetConfigs: targetConfigs({}, { [longRole]: "guided", [cappedRole]: "guided" }) } },
      inventory: { roles: ["default", longRole] },
    },
    { columns: 160 },
  );
  const initial = ws.frame(160);
  assert.ok(
    initial.some((line) => line.includes(`${longRole} [Guided OMP]`)),
    "the pane expands beyond the former 54-column cap",
  );
  const firstDivider = initial.find((line) => line.includes("│"));
  assert.ok(firstDivider);
  const padding = firstDivider.match(/^ */)?.[0].length ?? 0;
  const firstColumn = visibleTextWidth(firstDivider.slice(0, firstDivider.indexOf("│")));
  const maxLeftWidth = Math.floor((136 - 4) * 0.55);
  assert.ok(firstColumn > padding + 54);
  assert.ok(firstColumn <= padding + maxLeftWidth + 1, "the long list remains capped near 55% of the usable width");
  assertWidth(initial, 160, "wide long-role list");

  ws.press(KEY.down);
  const moved = ws.frame(160);
  const movedDivider = moved.find((line) => line.includes("│"));
  assert.ok(movedDivider);
  assert.equal(
    visibleTextWidth(movedDivider.slice(0, movedDivider.indexOf("│"))),
    firstColumn,
    "selection does not move the divider",
  );
  assertWidth(moved, 160, "wide moved long-role list");
});

test("Targets show routing, built-in, custom, override-count and Full OMP preset badges", () => {
  const ws = mountWorkspace({
    snapshot: {
      preferences: {
        customPresets: "my-preset=autonomous",
        targetConfigs: targetConfigs({
          "test/uncha": "unchained",
          "test/pure": "freehand",
          "test/tuned": "freehand+promptMode:normal+compaction:native",
          "test/custom": "autonomous",
          "test/stock": "stock",
        }),
      },
    },
    inventory: { models: ["test/model", "test/uncha", "test/pure", "test/tuned", "test/custom", "test/stock"] },
  });
  ws.press("m");
  const frame = ws.frame().join("\n");
  for (const badge of [
    "[routing]",
    "[Unchained]",
    "[Pure Freehand]",
    "[my-preset]",
    "[Pure Freehand +2]",
    "[Full OMP]",
  ]) {
    assert.ok(frame.includes(badge), `missing target badge ${badge}`);
  }
});

test("bare model IDs warn toward Advanced; role bindings show Model > Role and shared-role shadowing", () => {
  const prefs = {
    targetConfigs: targetConfigs({ "test/model": "guided" }, { default: "balanced", scout: "freehand" }),
  };
  const inventory = {
    models: ["test/model", "bare-only-id"],
    roles: ["scout", "task"],
    roleModels: { default: "test/model", scout: "test/model", task: "test/other" },
  };
  const ws = mountWorkspace({ snapshot: { preferences: prefs }, inventory });
  ws.press("m");
  let frame = ws.frame().join("\n");
  assert.ok(frame.includes("[see 4 Advanced]"));
  assert.ok(frame.includes("Role configs @default, @scout are not used on this model"));
  assert.ok(frame.includes("Precedence: Model > Role > Models rules > Agents rules > stock OMP"));

  ws.press(KEY.end, KEY.enter);
  let detail = ws.frame().join("\n");
  assert.ok(detail.includes("bare-only-id"));
  assert.ok(detail.includes("4 Advanced"));
  assert.ok(detail.includes("glob rule"));
  assert.ok(detail.includes("not in provider/id form"));
  ws.press(KEY.esc);

  ws.press("r", KEY.down);
  frame = ws.frame().join("\n");
  assert.ok(frame.includes("Bound OMP model: test/model"));
  assert.ok(frame.includes("The model config for test/model outranks this role config"));
  assert.ok(frame.includes("Roles @default also run test/model"));
});

test("selecting a model or role opens Presets and keeps the chosen target visible across tabs", () => {
  const model = mountWorkspace();
  model.press("m", KEY.down, KEY.enter);
  let frame = model.frame().join("\n");
  assert.ok(frame.includes("[2 Presets]"));
  assert.ok(frame.includes("Selected: Model test/saved-unlisted  [Guided OMP]"));
  assert.ok(frame.includes("▸ Edit current config"));
  model.press(KEY.enter);
  frame = model.frame().join("\n");
  assert.ok(frame.includes("[3 Config]"));
  assert.ok(frame.includes("Based on guided  |  No unsaved changes"));

  const role = mountWorkspace({ inventory: { roles: ["default", "scout"] } });
  role.press("r", KEY.down, KEY.enter);
  assert.match(role.frame().join("\n"), /\[2 Presets\]/);
  for (const tab of ["2 Presets", "3 Config", "4 Advanced", "1 Targets"]) {
    role.press(tab[0]);
    frame = role.frame().join("\n");
    assert.ok(frame.includes(`[${tab}]`));
    assert.ok(frame.includes("Selected: Role scout  [routing]"));
  }
  role.press("2", KEY.down, KEY.enter); // saved quick preset
  frame = role.frame().join("\n");
  assert.ok(frame.includes("loaded quick  |  Unsaved changes"));
  assert.equal(role.result, undefined, "preview does not save anything");
  role.press("s", KEY.enter);
  assert.deepEqual(role.result?.target, { kind: "role", id: "scout" });
  assert.deepEqual(role.result?.result?.config, { base: "balanced", overrides: { compaction: "native" } });
});

// ---- 3 Config: directly embedded editor, tab cycling, dirty guard and actions ----

test("Config embeds the feature editor, cycles feature sections, disables P, and clean digit switches are immediate", () => {
  const ws = mountWorkspace();
  ws.press("m", KEY.enter, "3");
  let frame = ws.frame().join("\n");
  assert.ok(frame.includes("[3 Config]"));
  assert.ok(frame.includes("[Tools & prompt]"));
  assert.ok(frame.includes("Selected: Model test/model"));
  assert.ok(frame.includes("Active session: freehand via agent (main)"));
  assert.ok(
    frame.includes("No exact config · Models/Agents rules, then stock OMP"),
    "no exact config shows routing then stock, not inherited defaults",
  );
  assert.ok(
    frame.includes("New-draft seed: native"),
    "rows are labelled as a new-draft seed, separate from effective routing",
  );
  assert.ok(!frame.includes("Inherits defaults"), "the old inherited-defaults status is gone");

  const beforePresetKey = ws.frame().join("\n");
  ws.press("P");
  assert.equal(ws.frame().join("\n"), beforePresetKey, "P is disabled inside the target editor");

  ws.press(KEY.tab);
  assert.ok(ws.frame().join("\n").includes("[Context editing]"));
  ws.press(KEY.backtab);
  assert.ok(ws.frame().join("\n").includes("[Tools & prompt]"));
  ws.press(KEY.backtabCsi);
  assert.ok(ws.frame().join("\n").includes("[OMP behavior]"));
  ws.press(KEY.tab);
  assert.ok(ws.frame().join("\n").includes("[Tools & prompt]"));

  ws.press("1");
  assert.ok(ws.frame().join("\n").includes("[1 Targets]"));
  ws.press("2");
  assert.ok(ws.frame().join("\n").includes("[2 Presets]"));
  ws.press("4");
  assert.ok(ws.frame().join("\n").includes("[4 Advanced]"));
});

test("dirty Config tab switches offer Keep editing, Review & save, or Discard & switch; Esc has a dirty guard", () => {
  const ws = mountWorkspace();
  ws.press("m", KEY.enter, "3", KEY.right, "2");
  let frame = ws.frame().join("\n");
  assert.ok(frame.includes("UNSAVED CHANGES — SWITCH TAB?"));
  assert.ok(frame.includes("Keep editing (stay)"));
  assert.ok(frame.includes("Review & save"));
  assert.ok(frame.includes("Discard changes & switch tab"));

  ws.press(KEY.enter); // Keep editing
  assert.ok(ws.frame().join("\n").includes("[3 Config]"));
  ws.press("2", KEY.down, KEY.enter); // Review & save
  assert.ok(ws.frame().join("\n").includes("REVIEW CHANGES"));
  ws.press(KEY.esc);
  assert.ok(ws.frame().join("\n").includes("Unsaved changes"));
  ws.press("2", KEY.down, KEY.down, KEY.enter); // Discard & switch
  assert.ok(ws.frame().join("\n").includes("[2 Presets]"));

  const esc = mountWorkspace();
  esc.press("m", KEY.enter, "3", KEY.right, KEY.esc);
  frame = esc.frame().join("\n");
  assert.ok(frame.includes("UNSAVED CHANGES — LEAVE EDITOR?"));
  assert.ok(frame.includes("Discard changes & exit"));
  esc.press(KEY.down, KEY.down, KEY.enter);
  assert.ok(esc.frame().join("\n").includes("[2 Presets]"));
  assert.equal(esc.result, undefined, "discard returns to Presets instead of closing the workspace");
});

test("S then Enter emits a confirmed edit-target save; C emits snapshot; clean Esc returns to Presets", () => {
  const save = mountWorkspace();
  save.press("m", KEY.enter, "3", KEY.right, "s");
  assert.ok(save.frame().join("\n").includes("REVIEW CHANGES"));
  save.press(KEY.enter);
  assert.equal(save.result?.kind, "edit-target");
  assert.deepEqual(save.result?.target, { kind: "model", id: "test/model" });
  assert.equal(save.result?.result?.action, "save");
  assert.equal(save.result?.result?.confirmed, true);

  const snapshot = mountWorkspace();
  snapshot.press("m", KEY.enter, "3");
  assert.match(snapshot.frame().join("\n"), /S Review & save.*C Save as preset/);
  snapshot.press("c");
  assert.equal(snapshot.result?.kind, "edit-target");
  assert.equal(snapshot.result?.result?.action, "snapshot");
  assert.equal(snapshot.result?.target?.id, "test/model");

  const cleanEsc = mountWorkspace();
  cleanEsc.press("m", KEY.enter, "3", KEY.esc);
  assert.ok(cleanEsc.frame().join("\n").includes("[2 Presets]"));
  assert.equal(cleanEsc.result, undefined);
});

// ---- 2 Presets: permanent built-ins, custom combinations and target-draft teleport ----

test("Presets shows each built-in’s practical and technical paragraphs once, without headings", () => {
  const ws = mountWorkspace({ initialTab: "presets" });
  const text = ws.frame().join("\n");
  const builtins = [
    ["Unchained", "unchained"],
    ["Pure Freehand", "freehand"],
    ["Freehand + Basic Tools", "freehand-core"],
    ["Freehand + OMP Tools", "freehand-omp"],
    ["Raw", "raw"],
    ["Autonomous", "autonomous"],
    ["Headless / Automation", "headless"],
    ["Lite / Small Model", "lite"],
    ["Subagent Worker", "worker"],
    ["Balanced", "balanced"],
    ["Guided OMP", "guided"],
    ["Native", "native"],
    ["Full OMP", "stock"],
  ];
  assert.ok(text.includes("quick [yours]"));
  for (const [name, base] of builtins) assert.ok(text.includes(`${name} (${base})`), `missing preset row ${name}`);
  assert.equal((text.match(/\[built-in\]/g) ?? []).length, 13);

  ws.press(KEY.down, KEY.down);
  for (let index = 0; index < builtins.length; index++) {
    const [name, base] = builtins[index];
    const doc = SETTING_DOCS.preset.choices[base];
    const checkParagraphs = (rows) => {
      const paragraphs = rows
        .map((row) => row.trim())
        .join("\n")
        .trim()
        .split(/\n{2,}/)
        .map((paragraph) => paragraph.replace(/\n/g, " "));
      assert.deepEqual(paragraphs.slice(0, 2), [doc.practical, doc.detail], name);
      assert.equal(paragraphs.filter((paragraph) => paragraph === doc.practical).length, 1, name);
      assert.doesNotMatch(paragraphs.join("\n"), /(?:Practical|Technical):/i);
      assert.ok(paragraphs[2]?.startsWith(base === "stock" ? "Policy:" : "Progress updates:"), name);
    };
    if (index) ws.press(KEY.down);
    const pane = ws
      .frame()
      .filter((line) => line.includes("│"))
      .map((line) => line.split("│")[1]);
    checkParagraphs(pane.slice(1));
    ws.press("?");
    const frame = ws.frame();
    checkParagraphs(frame.slice(3, -2));
    let detail = frame.join("\n");
    if (base !== "stock") {
      for (let page = 0; page < 8 && !detail.includes("Effective feature values:"); page++) {
        ws.press(KEY.pgdn);
        detail += `\n${ws.frame().join("\n")}`;
      }
      const valueSection = detail.slice(detail.lastIndexOf("Effective feature values:"));
      assert.ok(valueSection.includes("Effective feature values:"), `${name} lacks effective feature values`);
      assert.match(valueSection, /• .+:/, `${name} has no rendered effective feature value`);
      assert.doesNotMatch(
        valueSection,
        /• (Progress updates|Silent responses|Silent seconds|Max progress reminders|Context reminders|Context reminder interval|Context access|Transcript scope|Edit timing|Context edits):/,
        `${name} repeats summarized policy in the long list`,
      );
    }
    ws.press(KEY.esc);
  }
});

test("Presets preview summarizes effective reminder and model-edit policy for a periodic custom, active built-ins, and stock", () => {
  const modalText = (ws) => {
    ws.press("?");
    let text = "";
    for (let page = 0; page < 8; page++) {
      text += `\n${ws.frame().join("\n")}`;
      ws.press(KEY.pgdn);
    }
    ws.press(KEY.esc);
    return text.replace(/\s+/g, " ");
  };
  const userOnly =
    "4 Advanced · On demand: meter details, transcript editor/range/rollback, image staging. Completion check requires separate approval.";

  const custom = mountWorkspace({
    initialTab: "presets",
    snapshot: {
      preferences: {
        customPresets: "periodic_one=native+contextReminders:periodic+contextReminderInterval:7+contextEditing:paused",
      },
    },
  });
  custom.press(KEY.down);
  const customText = modalText(custom);
  assert.ok(customText.includes("Progress updates: Off"), "periodic custom resolves progress from its native base");
  assert.ok(
    customText.includes(
      "Context reminders: Periodic — every 7 completed tool rounds (suppressed while context edits are paused)",
    ),
    "periodic custom shows its overridden interval and paused suppression",
  );
  assert.ok(
    customText.includes("Model can edit context: Tool (no transcript file)"),
    "periodic custom shows native model-edit access",
  );
  assert.ok(
    customText.includes("context edits Paused — saved edits held, original history sent"),
    "periodic custom shows paused context edits",
  );
  assert.ok(customText.includes(userOnly), "custom preview separates user-only Advanced actions");
  custom.press(KEY.enter);
  assert.ok(custom.frame().join("\n").includes("loaded periodic_one"), "periodic custom still loads into Config");
  custom.press("s", KEY.enter);
  assert.deepEqual(
    custom.result?.result?.config,
    {
      base: "native",
      overrides: { contextReminders: "periodic", contextReminderInterval: 7, contextEditing: "paused" },
    },
    "periodic custom draft stays intact by value",
  );

  const ws = mountWorkspace({ initialTab: "presets" });
  const expectations = [
    [
      2,
      "Unchained",
      [
        "Progress updates: Off",
        "Context reminders: Off",
        "Model can edit context: Transcript file (transcript scope Full); timing Immediate",
      ],
    ],
    [
      3,
      "Pure Freehand",
      [
        "Progress updates: On — 5 silent responses OR 60s silent (cap 3 per silence streak)",
        "Context reminders: Adaptive",
        "Model can edit context: Transcript file (transcript scope Safe); timing Immediate",
      ],
    ],
    [
      4,
      "Freehand + Basic Tools",
      [
        "Model can edit context: Tool + file (transcript scope Safe)",
        "Hybrid profile memory tools: Lean — Native keeps only the memory tools OMP has enabled (no guarantee any are enabled)",
      ],
    ],
    [
      5,
      "Freehand + OMP Tools",
      [
        "Progress updates: On — 5 silent responses OR 60s silent (cap 3 per silence streak)",
        "Context reminders: Adaptive",
        "Model can edit context: Tool + file (transcript scope Safe); timing Cache-aware",
      ],
    ],
    [
      8,
      "Headless / Automation",
      [
        "Progress updates: Off",
        "Context reminders: Adaptive",
        "Model can edit context: Tool (no transcript file); timing Cache-aware",
      ],
    ],
    [
      11,
      "Balanced",
      [
        "Progress updates: On — 5 silent responses OR 60s silent (cap 3 per silence streak)",
        "Context reminders: Adaptive",
        "Model can edit context: Tool (no transcript file); timing Cache-aware",
      ],
    ],
    [
      12,
      "Guided OMP",
      [
        "Progress updates: On — 5 silent responses OR 60s silent (cap 3 per silence streak)",
        "Context reminders: Adaptive",
        "Model can edit context: Tool (no transcript file)",
      ],
    ],
    [
      14,
      "Full OMP",
      [
        "Policy: Full OMP (stock) bypass — no progress or context reminders, no model context edits, and Freehand stays out completely.",
      ],
    ],
  ];
  let cursor = 0;
  for (const [row, name, fragments] of expectations) {
    while (cursor < row) {
      ws.press(KEY.down);
      cursor++;
    }
    const text = modalText(ws);
    for (const fragment of fragments) assert.ok(text.includes(fragment), `${name} preview is missing: ${fragment}`);
    if (name === "Full OMP") {
      assert.doesNotMatch(
        text,
        /Effective feature values:/,
        "stock keeps the bypass instead of an effective-value list",
      );
      assert.doesNotMatch(text, /Progress updates: On/, "stock never shows progress reminders on");
      assert.doesNotMatch(
        text,
        /4 Advanced · On demand|transcript editor|Completion check requires/,
        "stock does not promise bypassed session commands",
      );
    }
    if (name === "Balanced") {
      const valueSection = text.slice(text.lastIndexOf("Effective feature values:"));
      assert.match(valueSection, /• .+:/, "Balanced still lists remaining effective values");
      assert.doesNotMatch(
        valueSection,
        /• (Progress updates|Context reminders|Context access|Edit timing):/,
        "Balanced does not repeat summarized policy in the long list",
      );
    }
  }
});

test("Enter on any built-in or saved preset teleports straight into Config with the preset loaded as a dirty draft", () => {
  const presets = [
    { label: "quick", steps: 0, expected: { base: "balanced", overrides: { compaction: "native" } } },
    { label: "Unchained", steps: 1, expected: { base: "unchained", overrides: {} } },
    { label: "Pure Freehand", steps: 2, expected: { base: "freehand", overrides: {} } },
    { label: "Freehand + Basic Tools", steps: 3, expected: { base: "freehand-core", overrides: {} } },
    { label: "Freehand + OMP Tools", steps: 4, expected: { base: "freehand-omp", overrides: {} } },
    { label: "Raw", steps: 5, expected: { base: "raw", overrides: {} } },
    { label: "Autonomous", steps: 6, expected: { base: "autonomous", overrides: {} } },
    { label: "Headless / Automation", steps: 7, expected: { base: "headless", overrides: {} } },
    { label: "Lite / Small Model", steps: 8, expected: { base: "lite", overrides: {} } },
    { label: "Subagent Worker", steps: 9, expected: { base: "worker", overrides: {} } },
    { label: "Balanced", steps: 10, expected: { base: "balanced", overrides: {} } },
    { label: "Guided OMP", steps: 11, expected: { base: "guided", overrides: {} } },
    { label: "Native", steps: 12, expected: { base: "native", overrides: {} } },
    { label: "Full OMP", steps: 13, expected: "stock" },
  ];
  for (const preset of presets) {
    const ws = mountWorkspace({ initialTab: "presets" });
    for (let i = 0; i <= preset.steps; i++) ws.press(KEY.down);
    ws.press(KEY.enter);
    const frame = ws.frame().join("\n");
    assert.ok(frame.includes("[3 Config]"), `${preset.label} opens Config directly`);
    assert.ok(frame.includes("Selected: Role default"));
    assert.ok(frame.includes("Unsaved changes"), `${preset.label} is a preview draft, not a saved config`);
    assert.ok(frame.includes(`loaded ${preset.label}`));
    if (preset.label === "Balanced") {
      ws.press("c");
      assert.equal(ws.result?.kind, "edit-target");
      assert.equal(ws.result?.result?.action, "snapshot");
      assert.deepEqual(ws.result?.result?.config, preset.expected);
    } else {
      ws.press("s", KEY.enter);
      assert.equal(ws.result?.kind, "edit-target");
      assert.equal(ws.result?.result?.action, "save");
      assert.equal(ws.result?.result?.confirmed, true);
      assert.deepEqual(ws.result?.result?.config, preset.expected);
    }
  }
});

test("built-ins reject rename/delete permanently; custom rename and delete respect references, pins, and read-only state", () => {
  const builtin = mountWorkspace({ initialTab: "presets" });
  builtin.press(KEY.down, KEY.down, "r");
  assert.ok(builtin.frame().join("\n").includes("Built-in presets are permanent"));
  assert.equal(builtin.result, undefined);
  builtin.press("d");
  assert.ok(builtin.frame().join("\n").includes("Built-in presets are permanent"));
  builtin.press("x");
  assert.ok(builtin.frame().join("\n").includes("Built-in presets are permanent"));

  const rename = mountWorkspace({ initialTab: "presets" });
  rename.press(KEY.down, "r");
  assert.deepEqual(rename.result, { kind: "preset-action", name: "quick", action: "rename" });

  const deleteAlias = mountWorkspace({
    snapshot: { preferences: { customPresets: "free_one=guided", targetConfigs: emptyTargets() } },
    initialTab: "presets",
  });
  deleteAlias.press(KEY.down, "x");
  assert.deepEqual(deleteAlias.result, { kind: "preset-action", name: "free_one", action: "delete" });

  const referenced = mountWorkspace({
    snapshot: { preferences: { customPresets: "used=balanced", models: "test/*=used", targetConfigs: emptyTargets() } },
    initialTab: "presets",
  });
  referenced.press(KEY.down, "d");
  assert.equal(referenced.result, undefined);
  assert.ok(referenced.frame().join("\n").includes("Cannot delete used"));

  const pinned = mountWorkspace({
    snapshot: { preferences: { customPresets: "pinned_one=guided;free_one=balanced", targetConfigs: emptyTargets() } },
    activeSessionPins: new Map([["sess-1", "pinned_one"]]),
    initialTab: "presets",
  });
  pinned.press(KEY.down, "r");
  assert.ok(pinned.frame().join("\n").includes("active session pin"));
  pinned.press("d");
  assert.ok(pinned.frame().join("\n").includes("Cannot delete pinned_one"));
  pinned.press(KEY.down, "r");
  assert.deepEqual(pinned.result, { kind: "preset-action", name: "free_one", action: "rename" });

  const readOnly = mountWorkspace({
    snapshot: {
      ignored: ["customPresets"],
      preferences: { customPresets: "free_one=guided", targetConfigs: emptyTargets() },
    },
    initialTab: "presets",
  });
  readOnly.press(KEY.down, "r");
  assert.equal(readOnly.result, undefined);
  assert.ok(readOnly.frame().join("\n").includes("Saved edits blocked"));
  readOnly.press("d");
  assert.equal(readOnly.result, undefined);
  assert.ok(readOnly.frame().join("\n").includes("Saved edits blocked"));
  readOnly.press("x");
  assert.equal(readOnly.result, undefined);
  assert.ok(readOnly.frame().join("\n").includes("Saved edits blocked"));
});

// ---- 4 Advanced: This session, diagnostics, maintenance and resets ----

test("Advanced explain is scrollable; live reset rows are conditional and require confirmation", () => {
  const noLive = mountWorkspace({ initialTab: "advanced" });
  assert.ok(!noLive.frame().join("\n").includes("Reset live /freehand"));
  noLive.press("?");
  assert.ok(noLive.frame().join("\n").includes("Active source:"));
  noLive.press(KEY.esc);

  const longExplain = Array.from(
    { length: 40 },
    (_, index) => `Explain row ${index + 1}: full configuration detail`,
  ).join("\n");
  const live = mountWorkspace(
    { initialTab: "advanced", liveAgents: "main=guided", liveModels: null, explain: longExplain },
    { columns: 120, rows: 18 },
  );
  live.press(KEY.enter);
  assert.ok(live.frame().join("\n").includes("Explain row 1:"));
  live.press(KEY.pgdn, KEY.pgdn, KEY.pgdn, KEY.pgdn, KEY.pgdn);
  assert.ok(live.frame().join("\n").includes("Explain row 40:"));
  live.press(KEY.esc, KEY.down);
  let frame = live.frame().join("\n");
  assert.ok(frame.includes("Reset live /freehand agents override"));
  assert.ok(!frame.includes("Reset live /freehand models override"));
  live.press(KEY.enter);
  frame = live.frame().join("\n");
  assert.ok(frame.includes("Confirm reset"));
  assert.ok(frame.includes("process-wide override"));
  assert.equal(live.result, undefined);
  live.press(KEY.enter);
  assert.deepEqual(live.result, { kind: "reset-rules", rule: "agents" });

  const modelLive = mountWorkspace({ initialTab: "advanced", liveAgents: null, liveModels: "*opus*=guided" });
  modelLive.press(KEY.down);
  const modelText = modelLive.frame().join("\n");
  assert.ok(!modelText.includes("Reset live /freehand agents override"));
  assert.ok(modelText.includes("Reset live /freehand models override"));
  modelLive.press(KEY.enter);
  assert.ok(modelLive.frame().join("\n").includes("Confirm reset"));
  modelLive.press(KEY.enter);
  assert.deepEqual(modelLive.result, { kind: "reset-rules", rule: "models" });
});

test("Advanced session presets require explicit review; Diagnostics reports shared role models and precedence", () => {
  const ws = mountWorkspace({
    initialTab: "advanced",
    inventory: { roleModels: { default: "test/model", scout: "test/model" } },
  });
  ws.press(KEY.down, KEY.enter); // auto
  let frame = ws.frame().join("\n");
  assert.ok(frame.includes("Review session preset · auto"));
  assert.ok(frame.includes("Scope: this session only"));
  assert.ok(frame.includes("Press Enter to apply to this session"));
  assert.equal(ws.result, undefined);
  ws.press(KEY.enter);
  assert.deepEqual(ws.result, { kind: "session-preset", name: "auto" });

  const diagnostics = mountWorkspace({
    initialTab: "advanced",
    inventory: { roles: ["default", "scout"], roleModels: { default: "test/model", scout: "test/model" } },
  });
  diagnostics.press(KEY.end, KEY.up, KEY.up, KEY.up, KEY.enter);
  frame = diagnostics.frame().join("\n");
  assert.ok(frame.includes("Shared role models"));
  assert.ok(frame.includes("test/model → default, scout"));
  assert.ok(frame.includes("Session override > Model config > Role config"));
});

test("Advanced diagnostics/edit/reload/reset-all actions and reset-all guard behavior", () => {
  const edit = mountWorkspace({ initialTab: "advanced" });
  edit.press(KEY.end, KEY.up, KEY.up, KEY.enter);
  assert.deepEqual(edit.result, { kind: "advanced" });

  const reload = mountWorkspace({ initialTab: "advanced" });
  reload.press(KEY.end, KEY.up, KEY.enter);
  assert.deepEqual(reload.result, { kind: "reload" });

  const empty = mountWorkspace({
    initialTab: "advanced",
    snapshot: { preferences: { targetConfigs: emptyTargets() } },
  });
  empty.press(KEY.end, KEY.enter);
  assert.equal(empty.result, undefined);
  assert.ok(empty.frame().join("\n").includes("There are no model or role configs to reset"));

  const readOnly = mountWorkspace({
    initialTab: "advanced",
    snapshot: { ignored: ["targetConfigs"], preferences: { targetConfigs: targetConfigs({ "test/model": "guided" }) } },
  });
  readOnly.press(KEY.end, KEY.enter);
  assert.equal(readOnly.result, undefined);
  assert.ok(readOnly.frame().join("\n").includes("Saved edits blocked"));

  const reset = mountWorkspace({
    initialTab: "advanced",
    snapshot: { preferences: { targetConfigs: targetConfigs({ "test/model": "guided" }, { scout: "balanced" }) } },
  });
  reset.press(KEY.end, KEY.enter);
  assert.ok(reset.frame().join("\n").includes("Confirm reset · all model & role configs"));
  reset.press(KEY.enter);
  assert.deepEqual(reset.result, { kind: "reset-all-targets" });
});

const SESSION_COMMAND_LABELS = [
  "This session · Meter details",
  "This session · Edit transcript",
  "This session · Summarize transcript range",
  "This session · Review transcript rollback",
  "This session · Completion check",
];
const SESSION_COMMANDS = ["meter details", "transcript edit", "transcript range", "transcript rollback", "completion"];
// Four later rows follow the session-command cluster: diagnostics, edit, reload, reset-all.
const SESSION_COMMAND_TAIL_ROWS = 4;
function pressSessionCommand(ws, index, key = KEY.enter) {
  const ups = SESSION_COMMAND_LABELS.length - 1 - index + SESSION_COMMAND_TAIL_ROWS;
  ws.press(KEY.end, ...Array(ups).fill(KEY.up), key);
}

test("Advanced places the six session commands after the existing This session rows, in contract order, before diagnostics and maintenance", () => {
  const ws = mountWorkspace({ initialTab: "advanced" }, { columns: 132, rows: 40 });
  const text = ws.frame().join("\n");
  const explain = text.indexOf("This session · Inspect active explanation");
  let previous = text.indexOf("This session · Preset: auto");
  assert.ok(explain >= 0 && explain < previous, "the existing This session rows are missing");
  for (const label of SESSION_COMMAND_LABELS) {
    const index = text.indexOf(label);
    assert.ok(index > previous, `${label} is missing or out of contract order`);
    previous = index;
  }
  const diagnostics = text.indexOf("Diagnostics · Routing, roles & settings health");
  assert.ok(diagnostics > previous, "session commands must come before Diagnostics");
  assert.ok(text.indexOf("Advanced · Edit raw plugin settings") > diagnostics);
  assert.ok(text.indexOf("Advanced · Reload saved plugin settings") > diagnostics);
  assert.ok(text.indexOf("Advanced · Reset all model & role configs") > diagnostics);
});

test("Enter on every session command finishes its exact freehand-command action even when saved settings are read-only", () => {
  const readOnly = { status: "unavailable", reason: "native saved settings are read-only" };
  SESSION_COMMAND_LABELS.forEach((_label, index) => {
    const ws = mountWorkspace({ initialTab: "advanced", snapshot: readOnly });
    assert.ok(ws.frame().join("\n").includes("Read-only: Saved edits disabled"));
    pressSessionCommand(ws, index);
    assert.deepEqual(ws.result, { kind: "freehand-command", command: SESSION_COMMANDS[index] });
  });
});

test("session command details state ownership and safety limits", () => {
  const expectations = [
    ["Meter details", [/on-demand/i, /no model text|never added to model text/i, /nothing is collected/i]],
    [
      "Edit transcript",
      [/native editor/i, /reversible Freehand overlay/i, /preview before commit/i, /originals? .*intact/i],
    ],
    [
      "Summarize transcript range",
      [/exact group range/i, /reversible Freehand overlay/i, /preview/i, /originals? .*intact/i],
    ],
    ["Review transcript rollback", [/review and confirm/i, /never automatic/i, /resumed or unproven edits/i]],
    [
      "Completion check",
      [/default off/i, /explicit argv/i, /one native continuation/i, /one recheck/i, /session-only/i],
    ],
  ];
  expectations.forEach(([name, patterns], index) => {
    const ws = mountWorkspace({ initialTab: "advanced" }, { columns: 120, rows: 40 });
    pressSessionCommand(ws, index, "?");
    const detail = ws.frame().join("\n").replace(/\s+/g, " ");
    assert.ok(detail.includes(`This session · ${name}`), `${name} detail title is missing`);
    for (const pattern of patterns) assert.match(detail, pattern, `${name} detail lacks ${pattern}`);
    assert.equal(ws.result, undefined, `${name} detail must not finish the workspace`);
  });
});

test("openSettingsWorkspace returns undefined when custom UI is absent or explicitly declines", async () => {
  const options = {
    snapshot: { status: "native", preferences: {}, ignored: [] },
    inventory: {},
    active: { preset: "freehand", source: "agent", rule: "main" },
    liveAgents: null,
    liveModels: null,
    explain: "ok",
  };
  assert.equal(await openSettingsWorkspace({ ui: {} }, options), undefined);
  assert.equal(await openSettingsWorkspace({ ui: { custom: async () => undefined } }, options), undefined);
});

// ---- End-to-end core.ts integration ----

test("Option A leaves an unassigned fresh session on stock OMP; a Role config activates Freehand and a Model config wins", async (t) => {
  const fresh = await coreHost(t, { config: {} });
  const stockStatus = await fresh.run("status");
  assert.match(stockStatus, /stock OMP for this session/);

  const role = await coreHost(t, {
    config: { targetConfigs: targetConfigs({}, { default: "balanced" }) },
  });
  const roleStatus = await role.run("status");
  assert.match(roleStatus, /preset=balanced/);
  assert.match(roleStatus, /presetSource=role-config/);

  const modelWins = await coreHost(t, {
    config: { targetConfigs: targetConfigs({ "test/model": "guided" }, { default: "balanced" }) },
  });
  const modelStatus = await modelWins.run("status");
  assert.match(modelStatus, /preset=guided/);
  assert.match(modelStatus, /presetSource=model-config/);
});

test("bare /freehand opens Targets for stock and active sessions; RPC and menu keep quick actions", async (t) => {
  for (const config of [{}, { agents: "main=freehand" }]) {
    const driver = customDriver();
    const h = await coreHost(t, { config, custom: driver.custom });
    const run = h.run("");
    await driver.ready;
    assert.match(driver.frame().join("\n"), /\[1 Targets\].*2 Presets.*3 Config/);
    assert.equal(h.dialogs.length, 0, "bare TUI command skips the control center");
    driver.press(KEY.esc);
    await run;
  }

  let customCalls = 0;
  const rpc = await coreHost(t, {
    config: { agents: "main=freehand" },
    custom: async () => {
      customCalls++;
    },
  });
  await rpc.run("");
  assert.equal(customCalls, 1);
  assert.ok(rpc.dialogs.at(-1)?.options.includes("Configure session"));
  await rpc.run("menu");
  assert.equal(customCalls, 1, "explicit menu must not try the overlay");
  assert.ok(rpc.dialogs.at(-1)?.options.includes("Configure session"));
});

test("RPC fallback when custom UI returns undefined opens native Targets dialogs and saves a target preset", async (t) => {
  const h = await coreHost(t, { config: {}, custom: async () => undefined });
  h.queue.push(
    (options) => options.find((item) => item.startsWith("Targets — configure")),
    (options) => options.find((item) => item.startsWith("Models — exact config")),
    (options) => options.find((item) => item.startsWith("test/model")),
    (options) => options.find((item) => item === "Apply a preset"),
    (options) => options.find((item) => item.includes("Unchained")),
  );
  h.confirmQueue.push(true);
  await h.run("settings");
  assert.ok(
    h.dialogs.some(
      (dialog) => dialog.kind === "select" && dialog.options.some((item) => item.startsWith("Targets — configure")),
    ),
  );
  assert.ok(h.dialogs.some((dialog) => dialog.kind === "select" && dialog.options.includes("Apply a preset")));
  assert.ok(h.writes.some((write) => write.key === "targetConfigs"));
  assert.equal(
    getTargetConfig({ targetConfigs: h.config.targetConfigs }, { kind: "model", id: "test/model" })?.base,
    "unchained",
  );
  assert.ok(
    !h.dialogs.some(
      (dialog) =>
        dialog.kind === "select" && /My config|my-config/i.test(dialog.title + " " + (dialog.options ?? []).join(" ")),
    ),
  );
});

test("workspace commit rejects an external targetConfigs change made while the draft is open", async (t) => {
  const driver = customDriver();
  const h = await coreHost(t, {
    config: { targetConfigs: emptyTargets() },
    custom: driver.custom,
  });
  const run = h.run("settings");
  await driver.ready;
  driver.press(KEY.enter, KEY.enter);
  driver.press(KEY.right);
  driver.press("s");
  h.setConfig({ ...h.config, targetConfigs: targetConfigs({ "test/other": "balanced" }) });
  driver.press(KEY.enter);
  await run;
  assert.equal(h.writes.length, 0, "a stale draft must not overwrite the outside edit");
  assert.match(h.notifications.at(-1)?.x ?? "", /changed externally.*targetConfigs|changed while the editor was open/i);
});

test("manager writes are hard-blocked when customPresets or targetConfigs is invalid/ignored", async (t) => {
  for (const [key, value] of [
    ["customPresets", "not valid ==="],
    ["targetConfigs", "not-json"],
  ]) {
    const driver = customDriver();
    const h = await coreHost(t, { config: { [key]: value }, custom: driver.custom });
    const run = h.run("settings");
    await driver.ready;
    assert.ok(driver.frame().join("\n").includes("Read-only:"), `${key} is visibly read-only`);
    driver.press("3");
    driver.press(KEY.right, "s", "c");
    assert.ok(driver.frame().join("\n").includes("Read-only:"));
    driver.press(KEY.esc, KEY.esc);
    await run;
    assert.equal(h.writes.length, 0, `${key} must never be replaced silently`);
  }
});

test("commit-time pin and stale live-override checks reject preset deletion", async (t) => {
  const pinnedDriver = customDriver();
  const pinned = await coreHost(t, {
    config: { agents: "main=freehand", customPresets: "temp_preset=balanced", targetConfigs: emptyTargets() },
    custom: pinnedDriver.custom,
  });
  const pinnedRun = pinned.run("presets");
  await pinnedDriver.ready;
  assert.ok(pinnedDriver.frame().join("\n").includes("temp_preset"));
  await pinned.run("preset temp_preset"); // Pin after the workspace took its snapshot.
  pinned.confirmQueue.push(true);
  pinnedDriver.press(KEY.down, "d");
  await pinnedRun;
  assert.equal(pinned.writes.length, 0);
  assert.equal(pinnedDriver.result?.kind, "preset-action");
  assert.equal(pinnedDriver.result?.action, "delete");
  assert.ok(pinned.notifications.some((item) => /pinned by 1 active session/.test(item.x)));

  const liveDriver = customDriver();
  const live = await coreHost(t, {
    config: { agents: "main=freehand", customPresets: "live_ref=balanced", targetConfigs: emptyTargets() },
    custom: liveDriver.custom,
  });
  await live.run("agents main=live_ref");
  const liveRun = live.run("presets");
  await liveDriver.ready;
  live.confirmQueue.push(true);
  liveDriver.press(KEY.down, "d");
  await liveRun;
  assert.equal(live.writes.length, 0);
  assert.match(live.notifications.at(-1)?.x ?? "", /live process override/);
});

test("partial multi-step rename reports recovery guidance after the ordered write fails", async (t) => {
  const driver = customDriver();
  let writeCount = 0;
  const h = await coreHost(t, {
    config: {
      agents: "main=old_name",
      customPresets: "old_name=balanced",
      targetConfigs: emptyTargets(),
    },
    custom: driver.custom,
    writeSetting: async (_name, _cwd, key, value) => {
      writeCount++;
      if (writeCount === 2) throw new Error("simulated disk failure");
      h.writes.push({ key, value });
      h.setConfig({ ...h.config, [key]: value });
    },
  });
  const run = h.run("presets");
  await driver.ready;
  h.queue.push("new_name");
  h.confirmQueue.push(true);
  driver.press(KEY.down, "r");
  await run;
  assert.equal(h.writes.length, 1, "the first rename step persists before the injected second-step failure");
  const notice = h.notifications.map((item) => item.x).join("\n");
  assert.match(notice, /partially applied/);
  assert.match(notice, /Reopen Settings › Presets to reconcile/);
  assert.ok(parseCustomPresets(h.config.customPresets).has("new_name"));
});

test("live override reset through Advanced persists, and reset-all clears saved model and role configs", async (t) => {
  const liveDriver = customDriver();
  const live = await coreHost(t, {
    config: { agents: "main", targetConfigs: emptyTargets() },
    custom: liveDriver.custom,
  });
  await live.run("agents main=guided");
  const liveRun = live.run("settings");
  await liveDriver.ready;
  liveDriver.press("4", KEY.down, KEY.enter, KEY.enter);
  await liveRun;
  assert.match(live.notifications.at(-1)?.x ?? "", /saved settings/);
  const rules = await live.run("agents");
  assert.doesNotMatch(rules, /session command override/);

  const resetDriver = customDriver();
  const reset = await coreHost(t, {
    config: {
      targetConfigs: targetConfigs({ "test/model": "guided" }, { scout: "balanced" }),
    },
    custom: resetDriver.custom,
  });
  const resetRun = reset.run("settings");
  await resetDriver.ready;
  resetDriver.press("4", KEY.end, KEY.enter, KEY.enter);
  await resetRun;
  assert.ok(reset.writes.some((write) => write.key === "targetConfigs"));
  assert.deepEqual(JSON.parse(reset.config.targetConfigs), { model: {}, role: {} });
});
