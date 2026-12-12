import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import freehand from "../../src/core.ts";
import { saveProfile } from "../../src/common.ts";
import { SETTINGS_SCHEMA, parseCustomPresets } from "../../src/settings.ts";
import { SETTING_DOCS } from "../../src/setting-docs.ts";
import { TRANSCRIPT_TRANSACTION_ENTRY } from "../../src/transcript-journal.ts";

export const DETAIL = (key, value) => `  ${SETTING_DOCS[key].choices?.[value]?.detail ?? SETTING_DOCS[key].help}`;

export const text = (value) => ({ type: "text", text: value });
export const call = (id, name) => ({ type: "toolCall", id, name, arguments: { x: "private argument" } });
export const result = (id, name, body) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: name,
  content: [text(body)],
});
export const msg = (id, role, content, more = {}) => ({
  id,
  type: "message",
  message: { role, content, ...more },
});
export const usage = (cost = 1) => ({
  input: 10,
  output: 5,
  cacheRead: 90,
  cacheWrite: 10,
  cost: { total: cost },
});
export const legacy = {
  version: 1,
  profile: "context",
  memoryMode: "native",
  promptMode: "minimal",
  skillMode: "catalog",
  autoTelemetry: false,
  effortGrant: null,
};
export const model = {
  provider: "test",
  id: "model",
  api: "anthropic-messages",
  thinking: { efforts: ["low", "medium", "high", "max"] },
};
export const temp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fh-test-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
export const j = JSON.parse;
export const transactionEntries = (h) => h.branch.filter((e) => e.customType === TRANSCRIPT_TRANSACTION_ENTRY);
export const transactionCommits = (h) => transactionEntries(h).filter((e) => e.data?.kind === "commit");
export const transactionRollbacks = (h) => transactionEntries(h).filter((e) => e.data?.kind === "rollback");

export const sample = () => {
  const a = result("a", "read", "Case [ABC] " + "A".repeat(500));
  const b = result("b", "bash", "Case [ABC] " + "B".repeat(600));
  const c = result("c", "grep", "next evidence " + "C".repeat(400));
  return [
    msg("u1", "user", "Case [ABC] requirement"),
    msg("a1", "assistant", [
      text("Case [ABC] design"),
      { type: "thinking", thinking: "REASON_SECRET" },
      call("a", "read"),
      call("b", "bash"),
    ]),
    { id: "r1", type: "message", message: a },
    { id: "r2", type: "message", message: b },
    msg("u2", "user", [text("next request")]),
    msg("a2", "assistant", [call("c", "grep")]),
    { id: "r3", type: "message", message: c },
  ];
};

const zNode = {
  optional() {
    return this;
  },
};
export const z = new Proxy({}, { get: () => () => zNode });

export async function host(t, opt = {}) {
  const dir = temp(t),
    profilePath = path.join(dir, "freehand-profile.json");
  if (opt.saved) saveProfile(opt.saved, profilePath);
  const events = {},
    commands = {},
    tools = {},
    notifications = [],
    status = [],
    widgets = [],
    dialogs = [],
    queue = [],
    confirmQueue = [],
    writes = [],
    forms = [],
    formQueue = [];
  let native = opt.nativeTools ?? [
    "bash",
    "read",
    "grep",
    "task",
    "context_notes",
    "new_context",
    "recall",
    "edit",
    "write",
  ];
  let selection = native.slice(),
    effort = "high",
    sets = 0,
    branchReads = 0,
    ledgerReads = 0,
    settingsReads = 0,
    config = opt.config ?? {};
  const setConfig = (x) => (config = x);
  const branch = sample(),
    journal = () => branch;
  const formDialog =
    opt.form === false
      ? undefined
      : async (html, options) => {
          forms.push({ html, options });
          const q = formQueue.shift();
          return typeof q === "function" ? q(html, options) : q;
        };
  // A unique session id per host keeps the default transcript file path
  // (tmpdir/omp-freehand/<sessionId>/transcript.json) collision-free when
  // test files run in parallel processes.
  const sessionId = `root-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const ctx = {
    agent: { kind: "main" },
    cwd: dir,
    model: { ...model },
    hasUI: !!opt.ui,
    waitForIdle: async () => {},
    skills: [],
    getContextUsage: () => ({ tokens: 1234, contextWindow: 10000 }),
    models: { list: () => [model], current: () => model },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => {
        branchReads++;
        return journal();
      },
      getUsageStatistics: () => {
        ledgerReads++;
        return { cost: 2, subagentCost: 0, input: 1, output: 5, cacheRead: 9, cacheWrite: 1, totalTokens: 16 };
      },
    },
    ui: {
      notify: (x, type) => notifications.push({ x, type }),
      setStatus: (k, v) => status.push({ k, v }),
      setWidget: (k, v) => widgets.push({ k, v }),
      formDialog,
      select: async (title, options) => {
        dialogs.push({ title, options });
        const q = queue.shift();
        return typeof q === "function" ? q(options, title) : typeof q === "number" ? options[q] : q;
      },
      confirm: async (title, message) => {
        dialogs.push({ title, message });
        return confirmQueue.shift() ?? false;
      },
      input: async (title, placeholder) => {
        dialogs.push({ title, placeholder });
        return queue.shift();
      },
    },
  };
  if (opt.custom) ctx.ui.custom = opt.custom;
  const pi = {
    zod: z,
    on: (name, fn) => (events[name] = fn),
    registerTool: (def) => (tools[def.name] = def),
    registerCommand: (name, def) => (commands[name] = def),
    getActiveTools: () => selection.slice(),
    getAllTools: () =>
      [...new Set([...native, ...Object.keys(tools), ...(opt.duplicate ? ["freehand_context"] : [])])].map((name) => ({
        name,
      })),
    setActiveTools: async (names) => {
      sets++;
      selection = names.slice();
    },
    getThinkingLevel: () => effort,
    setThinkingLevel: (x) => {
      effort = x;
    },
    appendEntry: async (customType, data) => branch.push({ type: "custom", customType, data }),
  };
  const writeSetting =
    opt.writeSetting ??
    (async (name, cwd, key, value) => {
      writes.push({ name, cwd, key, value });
      setConfig({ ...config, [key]: value });
    });
  const f = opt.factory ?? freehand;
  f(pi, {
    nativeSettings: !!opt.native,
    readSettings: async () => {
      settingsReads++;
      if (config instanceof Error) throw config;
      return config;
    },
    writeSetting,
    resolvePath: async () => ({ path: opt.noScope ? null : profilePath, source: "test-scope" }),
    ...(opt.nativeAdapter ? { nativeAdapter: opt.nativeAdapter } : {}),
    host: opt.host,
  });
  if (!opt.defer) await events.session_start({}, ctx);
  const execute = async (params, other = ctx, signal) => {
    const r = await tools.freehand_context.execute("call", params, signal, undefined, other);
    return r.content[0].text;
  };
  const run = async (cmd) => {
    await commands.freehand.handler(cmd, ctx);
    return notifications.at(-1)?.x ?? "";
  };
  const observe = () =>
    events.context({ messages: branch.filter((x) => x.type === "message").map((x) => x.message) }, ctx);
  const prep = (blocks = ["ordinary system prompt"]) => events.before_agent_start({ systemPrompt: blocks }, ctx);
  const turn = async () =>
    events.turn_end({ turnIndex: branch.length, message: { role: "assistant", usage: usage() } }, ctx);
  const toolResult = (e = { toolName: "read" }) => events.tool_result(e, ctx);
  t.after(async () => {
    try {
      await events.session_shutdown?.({}, ctx);
    } catch {}
  });
  return {
    dir,
    profilePath,
    ctx,
    pi,
    events,
    commands,
    tools,
    branch,
    notifications,
    status,
    widgets,
    dialogs,
    forms,
    queue,
    formQueue,
    confirmQueue,
    writes,
    execute,
    run,
    observe,
    prep,
    turn,
    toolResult,
    get config() {
      return config;
    },
    get selection() {
      return selection;
    },
    get effort() {
      return effort;
    },
    get sets() {
      return sets;
    },
    get branchReads() {
      return branchReads;
    },
    get ledgerReads() {
      return ledgerReads;
    },
    get settingsReads() {
      return settingsReads;
    },
    setConfig,
  };
}

export const decodeHtml = (s) =>
  String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

export const tagAttrs = (tag) =>
  Object.fromEntries(
    [...String(tag).matchAll(/\s([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)].map((m) => [
      m[1].toLowerCase(),
      decodeHtml(m[2] ?? m[3] ?? m[4] ?? ""),
    ]),
  );

export function formControls(html) {
  const out = new Map();
  for (const block of String(html).matchAll(/<select\b[^>]*>[\s\S]*?<\/select>/gi)) {
    const attrs = tagAttrs(block[0].match(/^<select\b[^>]*>/i)[0]);
    if (!attrs.name) continue;
    const rows = [...block[0].matchAll(/<option\b[^>]*>([\s\S]*?)<\/option>/gi)].map((m) => {
      const option = tagAttrs(m[0].match(/^<option\b[^>]*>/i)[0]);
      return {
        value: option.value ?? "",
        selected: "selected" in option,
        text: decodeHtml(m[1].replace(/<[^>]*>/g, ""))
          .replace(/\s+/g, " ")
          .trim(),
      };
    });
    out.set(attrs.name, {
      kind: "select",
      name: attrs.name,
      multiple: "multiple" in attrs,
      options: rows,
      selected: rows.find((row) => row.selected)?.value,
    });
  }
  for (const tag of String(html).matchAll(/<input\b[^>]*>/gi)) {
    const attrs = tagAttrs(tag[0]);
    if (!attrs.name) continue;
    if (attrs.type === "radio" || attrs.type === "checkbox") {
      const row = { value: attrs.value ?? "", checked: "checked" in attrs };
      const existing = out.get(attrs.name);
      if (existing?.kind === "choice") existing.options.push(row);
      else
        out.set(attrs.name, {
          kind: "choice",
          name: attrs.name,
          options: [row],
          selected: row.checked ? row.value : undefined,
        });
    } else
      out.set(attrs.name, {
        kind: "input",
        name: attrs.name,
        type: attrs.type ?? "text",
        value: attrs.value ?? "",
        min: attrs.min,
        max: attrs.max,
      });
  }
  return out;
}

export function formLabels(html) {
  const out = new Map();
  for (const label of String(html).matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)) {
    const attrs = tagAttrs(label[0].match(/^<label\b[^>]*>/i)[0]);
    if (attrs.for)
      out.set(
        attrs.for.replace(/^omp-freehand-/, ""),
        decodeHtml(label[1].replace(/<[^>]*>/g, ""))
          .replace(/\s+/g, " ")
          .trim(),
      );
  }
  return out;
}

export function formChoice(control) {
  assert(control, "expected a form control");
  const options = control.options.map((option) => option.value);
  const selectedRows =
    control.kind === "select"
      ? control.options.filter((option) => option.selected)
      : control.options.filter((option) => option.checked);
  assert.equal(selectedRows.length, 1, `exactly one selected option for ${control.name}`);
  return { kind: control.kind, options, selected: selectedRows[0].value };
}

export function assertNativeForm(html, current) {
  const controls = formControls(html),
    labels = formLabels(html);
  assert.equal(labels.get("toolProfile"), "Tool access");
  const presetControl = controls.get("preset");
  const preset = formChoice(presetControl);
  assert(["select", "choice"].includes(preset.kind));
  assert.deepEqual([...preset.options].sort(), [...SETTINGS_SCHEMA.preset.values].sort());
  assert.equal(preset.selected, String(current.preset ?? "inherit"));
  const inherit = presetControl.options.find((option) => option.value === "inherit");
  assert(inherit, "preset offers inherit");
  assert.match(inherit.text, /saved profile/i);
  for (const [key, field] of Object.entries(SETTINGS_SCHEMA)) {
    if (key === "targetConfigs") {
      assert.ok(!controls.has(key), "target configs are kept out of the raw form");
      continue;
    }
    const control = controls.get(key);
    assert(control, `form includes ${key}`);
    assert(labels.get(key), `form labels ${key}`);
    const expected = String(current[key] ?? field.default);
    if (field.type === "number") {
      assert.equal(control.kind, "input");
      assert.equal(control.type, "number");
      assert.equal(control.value, expected);
      assert.equal(control.min, String(field.min));
      assert.equal(control.max, String(field.max));
    } else if (field.type === "string") {
      assert.equal(control.kind, "input");
      assert.equal(control.type, "text");
      assert.equal(control.value, expected);
    } else {
      const choice = formChoice(control);
      const offered =
        field.type === "boolean"
          ? ["true", "false"]
          : field.values.filter((value) => !(key === "toolProfile" && value === "off" && expected !== "off"));
      assert.deepEqual([...choice.options].sort(), [...offered].sort());
      assert.equal(choice.selected, expected);
      if (field.type === "enum")
        for (const option of control.options)
          assert(option.text.length > option.value.length, `${key}=${option.value} explains its wire value`);
    }
  }
}

// Helpers shared by the preset-manager, workspace-editor, and reminder tests.
export const pickStart = (prefix) => (options) => options.find((option) => option.startsWith(prefix));

export const EDITOR_KEYS = {
  tab: "\t",
  backtab: "\x1b[Z",
  down: "\x1b[B",
  enter: "\r",
  esc: "\x1b",
};

export function customEditor() {
  const editor = { component: undefined, options: undefined };
  editor.ready = new Promise((resolve) => {
    editor.opened = resolve;
  });
  editor.custom = (factory, options) => {
    editor.options = options;
    return new Promise((resolve) => {
      editor.component = factory(
        { size: () => ({ columns: 100, rows: 34 }), requestRender: () => {} },
        { fg: (_color, text) => text, bold: (text) => text },
        {},
        resolve,
      );
      editor.opened(editor.component);
    });
  };
  editor.press = (...keys) => {
    for (const key of keys) editor.component.handleInput(key);
  };
  editor.frame = () => editor.component.render(100);
  return editor;
}

export const editorOpened = (editor, run) =>
  Promise.race([
    editor.ready,
    run.then(() => {
      throw new Error("the custom editor did not open");
    }),
  ]);

export const definitionOf = (text) => parseCustomPresets(`working=${text}`).get("working");

export const silentReply = (h, id, tools = 1) => {
  assert.equal(typeof h.events.assistant_message, "function", "host observes finalized assistant replies");
  h.events.assistant_message(
    {
      message: {
        id,
        role: "assistant",
        content: Array.from({ length: tools }, (_, i) => call(`${id}-t${i}`, "read")),
      },
    },
    h.ctx,
  );
};

export const visibleReply = (h, id) =>
  h.events.assistant_message({ message: { id, role: "assistant", content: [text("visible progress update")] } }, h.ctx);
