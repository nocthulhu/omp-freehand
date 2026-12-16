import assert from "node:assert/strict";
import test from "node:test";
import {
  openConfigEditor,
  createTerminalInputParser,
  tokenizeTerminalInput,
  visibleTextWidth,
} from "../src/config-editor.ts";
import { PRESET_SECTIONS, configEditorField } from "../src/ui.ts";

// Native rows editor under a mocked TUI. ctx.ui.custom receives the factory and calls it with a host
// (size, requestRender), a theme (fg, bold) and done; the promise custom returns settles with done's value.
function mockedEditor({ width = 100, rows = 34 } = {}) {
  const session = { component: undefined, result: undefined, opts: undefined, styles: [], renders: 0, width, rows };
  const host = {
    size: () => ({ columns: session.width, rows: session.rows }),
    requestRender: () => {
      session.renders++;
    },
  };
  const theme = {
    fg: (color, text) => {
      session.styles.push(color);
      return text;
    },
    bold: (text) => text,
  };
  const ctx = {
    ui: {
      custom: (factory, opts) => {
        session.opts = opts;
        return new Promise((resolve) => {
          session.component = factory(host, theme, {}, (result) => {
            session.result = result;
            resolve(result);
          });
        });
      },
    },
  };
  return {
    ctx,
    session,
    resize: (w, r) => {
      session.width = w;
      session.rows = r;
    },
    frame: (w = session.width) => session.component.render(w),
    press: (...keys) => {
      for (const key of keys) session.component.handleInput(key);
    },
  };
}
const KEY = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  tab: "\t",
  backtab: "\x1b[Z",
  backtabMod: "\x1b[1;2Z",
  enter: "\r",
  esc: "\x1b",
  escCsiU: "\x1b[27u",
  del: "\x1b[3~",
  backspace: "\x7f",
  pgup: "\x1b[5~",
  pgdn: "\x1b[6~",
  home: "\x1b[H",
  end: "\x1b[F",
};
const typed = (text) => [...text];

const LONG_HELP =
  "Controls how Freehand manages history compaction across long sessions. ".repeat(8) + "FINAL_HELP_MARKER";
const FIELDS = {
  telemetryInterval: {
    key: "telemetryInterval",
    label: "Pulse interval",
    help: "Turns between pulses.",
    base: { value: undefined, label: "8 · default" },
    range: { min: 1, max: 128, step: 1, defaultValue: 8 },
  },
  pressureThreshold: {
    key: "pressureThreshold",
    label: "Pressure threshold",
    help: "Context percent for cleanup.",
    base: { value: undefined, label: "60 · default" },
    range: { min: 0, max: 95, step: 5, defaultValue: 60 },
  },
  compaction: {
    key: "compaction",
    label: "Compaction",
    help: LONG_HELP,
    base: { value: undefined, label: "Native · default" },
    choices: [
      { value: "native", label: "Native", description: "OMP compacts on its own schedule." },
      { value: "last-resort", label: "Last resort", description: "Compacts only near the limit." },
      { value: "freehand", label: "Freehand", description: "Freehand compaction near the limit." },
    ],
  },
  promptMode: {
    key: "promptMode",
    label: "Prompt style",
    help: "Prompt sent to the model.",
    base: { value: undefined, label: "Normal · default" },
    choices: [
      { value: "minimal", label: "Minimal", description: "Shorter general tactics." },
      { value: "raw", label: "Raw", description: "Fewest stock rules." },
    ],
  },
};
const SECTIONS = [
  { name: "Telemetry & display", keys: ["telemetryInterval", "pressureThreshold", "compaction"] },
  { name: "Prompt", keys: ["promptMode"] },
];
const PRESETS = [
  {
    label: "Balanced · built-in",
    detail: "Minimal prompt, periodic pulse.",
    config: { base: "balanced", overrides: {} },
  },
  {
    label: "Portable · saved",
    detail: "Saved preset based on guided.",
    config: { base: "guided", overrides: { compaction: "last-resort" } },
  },
  { label: "Full OMP · built-in", detail: "Freehand stays out completely.", config: "stock" },
];
const editorOptions = (extra = {}) => ({
  title: "Model: test/model",
  start: undefined,
  defaults: { base: "freehand", overrides: {} },
  sections: SECTIONS,
  field: (key) => FIELDS[key],
  presets: PRESETS,
  supportsInheritance: true,
  supportsSnapshot: true,
  ...extra,
});
function open(extra, size) {
  const editor = mockedEditor(size);
  return { ...editor, pending: openConfigEditor(editor.ctx, editorOptions(extra)) };
}

test("several settings show at once, with defaults, edited values, effective source and focused row", async () => {
  const { frame, session, press, pending } = open({
    start: { base: "freehand", overrides: { pressureThreshold: 65 } },
    effectiveSource: "agent-config (main)",
  });
  const lines = frame();
  assert.equal(session.opts.overlayOptions.fullscreen, true);
  assert.ok(lines.some((line) => line.includes("FREEHAND SETTINGS  /  Model: test/model")));
  assert.ok(lines.some((line) => line.includes("Based on freehand  |  No unsaved changes")));
  assert.ok(lines.some((line) => line.includes("Session active: agent-config (main)")));
  assert.ok(lines.some((line) => line.includes("[Telemetry & display]  /  Prompt")));
  assert.ok(lines.some((line) => line.includes("› Pulse interval") && line.includes("8 · default")));
  assert.ok(lines.some((line) => line.includes("Pressure threshold") && line.includes("* 65")));
  assert.ok(lines.some((line) => line.includes("Compaction") && line.includes("Native · default")));
  assert.ok(session.styles.includes("accent"));
  press(KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });
});

test("Tab and Shift+Tab (including modified backtab) move between sections; Up and Down move focus inside one", async () => {
  const { frame, press, pending } = open();
  press(KEY.tab);
  assert.ok(frame().some((line) => line.includes("Telemetry & display  /  [Prompt]")));
  assert.ok(frame().some((line) => line.includes("› Prompt style")));
  press(KEY.backtabMod);
  assert.ok(frame().some((line) => line.includes("[Telemetry & display]  /  Prompt")));
  press(KEY.down);
  assert.ok(frame().some((line) => line.includes("› Pressure threshold")));
  press(KEY.down, KEY.down);
  assert.ok(frame().some((line) => line.includes("› Pulse interval")));
  press(KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });
});

test("a fixed full-height viewport follows the focused row across sections, resize and long help", async () => {
  const keys = Array.from({ length: 30 }, (_, index) => `feature${index}`);
  const sections = [
    { name: "Features", keys },
    { name: "Prompt", keys: ["promptMode"] },
  ];
  const field = (key) =>
    FIELDS[key] ?? {
      key,
      label: `Setting ${key.slice(7).padStart(2, "0")}`,
      help: Number(key.slice(7)) % 2 ? LONG_HELP : "Short help.",
      base: { value: undefined, label: "Default" },
    };
  for (const [width, rows] of [
    [44, 12],
    [70, 24],
    [120, 24],
    [120, 50],
  ]) {
    const editor = open(
      {
        sections,
        field,
        topTabs: {
          labels: ["1 Targets", "2 Presets", "3 Config", "4 Advanced"],
          active: 2,
          selectedBanner: "Selected: Model test/model",
          activeBanner: "Active session: freehand",
        },
      },
      { width, rows },
    );
    for (let index = 0; index < keys.length; index++) {
      const frame = editor.frame();
      assert.equal(frame.length, rows);
      assert.ok(
        frame.some((line) => line.includes(`› Setting ${String(index).padStart(2, "0")}`)),
        `focused row ${index} at ${width}x${rows}`,
      );
      assert.ok(frame.some((line) => line.includes("C Save as preset")));
      editor.press(KEY.down);
    }
    editor.press(KEY.end);
    editor.resize(50, 15);
    assert.equal(editor.frame().length, 15);
    assert.ok(editor.frame().some((line) => line.includes("› Setting 29")));
    editor.press(KEY.tab);
    assert.ok(editor.frame().some((line) => line.includes("› Prompt style")));
    editor.press(KEY.backtab);
    assert.ok(editor.frame().some((line) => line.includes("› Setting 00")));
    editor.press(KEY.esc);
    assert.deepEqual(await editor.pending, { action: "cancel" });
  }
});

test("dirty guard can save the draft as a preset without saving it to the target", async () => {
  const { frame, press, pending } = open();
  press(KEY.right, KEY.esc);
  assert.ok(frame().some((line) => line.includes("Save as preset")));
  press(KEY.up, KEY.enter);
  assert.deepEqual(await pending, {
    action: "snapshot",
    config: { base: "freehand", overrides: { telemetryInterval: 9 } },
  });
});

test("help sits beside the list when wide and below it when narrow, and full text is scrollable and readable via ?", async () => {
  const wide = open();
  assert.ok(wide.frame(100).some((line) => line.includes("│ Turns between pulses.")));
  wide.press(KEY.down, KEY.down);
  wide.press("]");
  wide.press("?");
  let detailLines = wide.frame(100);
  assert.ok(detailLines.some((line) => line.includes("DETAILS  /  Compaction")));
  assert.ok(
    detailLines.some((line) => line.includes("FINAL_HELP_MARKER")) ||
      (() => {
        wide.press(KEY.pgdn);
        return wide.frame(100).some((line) => line.includes("FINAL_HELP_MARKER"));
      })(),
  );
  wide.press("?");
  assert.ok(!wide.frame(100).some((line) => line.includes("DETAILS  /  Compaction")));
  wide.press(KEY.esc);
  assert.deepEqual(await wide.pending, { action: "cancel" });

  const narrow = open({}, { width: 70, rows: 24 });
  const lines = narrow.frame(70);
  assert.ok(!lines.some((line) => line.includes("│")));
  const lastRow = lines.findIndex((line) => line.includes("Compaction"));
  const help = lines.findIndex((line) => line.includes("Turns between pulses."));
  assert.ok(lastRow >= 0 && help > lastRow, "the help text follows the list");
  narrow.press(KEY.down, KEY.down, "?");
  assert.ok(narrow.frame(70).some((line) => line.includes("DETAILS  /  Compaction")));
  narrow.press(KEY.pgdn, KEY.pgdn);
  assert.ok(narrow.frame(70).some((line) => line.includes("Freehand compaction near the limit.")));
  narrow.press(KEY.esc, KEY.esc);
  assert.deepEqual(await narrow.pending, { action: "cancel" });
});

test("the Config list fits its content on a wide pane and stacks help on resize", async () => {
  const label = "Background context compaction policy";
  const option = "Preserve instruction order";
  const help = "Keep tool instructions visible during long background runs.";
  const description = "Prefer context from the active task.";
  const { frame, press, resize, pending } = open(
    {
      start: { base: "freehand", overrides: { compaction: "last-resort" } },
      sections: [{ name: "Compaction", keys: ["compaction", "telemetryInterval"] }],
      field: (key) =>
        key === "compaction"
          ? { ...FIELDS.compaction, label, help, choices: [{ value: "last-resort", label: option, description }] }
          : FIELDS[key],
    },
    { width: 233 },
  );
  const wide = frame();
  assert.ok(wide[0].indexOf("FREEHAND SETTINGS") > 40, "content has an outer margin on a wide pane");
  const focused = wide.find((line) => line.includes(`› ${label}`) && line.includes("│"));
  assert.ok(focused, "the full field label is visible beside help");
  const divider = focused.indexOf("│");
  const cell = focused.slice(0, divider);
  assert.ok(cell.trimEnd().endsWith(`* ${option}`), "the full edited value is visible");
  assert.ok(cell.length - cell.trimEnd().length <= 8, "the divider stays close to the value");
  assert.ok(
    wide.some((line) => line.includes(`│ ${help}`)),
    "the help has room for a full sentence",
  );

  press(KEY.down);
  assert.equal(
    frame()
      .find((line) => line.includes("› Pulse interval"))
      ?.indexOf("│"),
    divider,
    "focus does not move the divider",
  );
  press(KEY.up, KEY.enter);
  assert.ok(frame().some((line) => line.includes(`› ${option}`) && line.includes("current") && line.includes("│")));
  assert.ok(frame().some((line) => line.includes(`│ ${description}`)));
  press(KEY.esc);

  resize(68, 24);
  const narrow = frame();
  assert.equal(narrow[0].indexOf("FREEHAND SETTINGS"), 2);
  assert.ok(narrow.every((line) => !line.includes("│") && visibleTextWidth(line) <= 68));
  assert.ok(
    narrow.some(
      (line) => line.includes("› Background context compaction") && line.includes("…") && line.includes(option),
    ),
  );
  const lastRow = narrow.findIndex((line) => line.includes("Pulse interval"));
  assert.ok(
    lastRow >= 0 && narrow.findIndex((line) => line.includes(help)) > lastRow,
    "help follows the settings list",
  );
  press(KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });
});

test("full Config detail and review share the centered wrapping width on a wide pane", async () => {
  const first =
    "Preserve the most useful context from earlier turns so the model can continue the current task without losing its constraints.";
  const last = "Then keep enough room visible for the next operation.";
  const document = `${first} ${last}`;
  const { frame, press, pending } = open(
    {
      field: (key) => (key === "telemetryInterval" ? { ...FIELDS[key], help: document } : FIELDS[key]),
      reviewLines: () => [document],
    },
    { width: 233 },
  );
  const inset = frame()[0].indexOf("FREEHAND SETTINGS");
  for (const [keys, heading] of [
    [["?"], "DETAILS"],
    [[KEY.esc, KEY.right, "s"], "REVIEW CHANGES"],
  ]) {
    press(...keys);
    const lines = frame();
    assert.equal(lines.length, 34);
    assert.ok(lines.some((line) => line.trimStart().startsWith(heading)));
    const firstLine = lines.findIndex((line) => line.trimStart().startsWith("Preserve the most useful context"));
    const wrapped = lines.slice(firstLine, firstLine + 2);
    assert.ok(firstLine >= 0 && wrapped[1]?.trim(), "the document wraps in both readers");
    assert.equal(wrapped.map((line) => line.trim()).join(" "), document);
    assert.ok(inset > 40 && wrapped.every((line) => line.search(/\S/) === inset));
  }
  press(KEY.enter);
  assert.equal((await pending).action, "save");
});

test("a preset loads into the same view, edits happen, then S opens in-editor Review and Enter confirms once", async () => {
  const library = structuredClone(PRESETS);
  const { frame, press, pending } = open();
  press("p");
  let lines = frame();
  assert.ok(lines.some((line) => line.includes("LOAD A PRESET INTO THE DRAFT")));
  for (const name of ["Balanced · built-in", "Portable · saved", "Full OMP · built-in"])
    assert.ok(
      lines.some((line) => line.includes(name)),
      name,
    );
  press(KEY.down, KEY.enter);
  lines = frame();
  assert.ok(lines.some((line) => line.includes("Based on guided · loaded Portable · saved  |  Unsaved changes")));
  assert.ok(lines.some((line) => line.includes("› Pulse interval")));
  press(KEY.enter, ...typed("4"), KEY.enter);
  assert.ok(frame().some((line) => line.includes("Pulse interval") && line.includes("* 4")));
  press(KEY.down, KEY.down, KEY.enter, KEY.down, KEY.enter);
  assert.ok(frame().some((line) => line.includes("Compaction") && line.includes("* Freehand")));
  // S opens in-editor Review first; Esc goes back without saving; S + Enter confirms.
  press("s");
  lines = frame();
  assert.ok(lines.some((line) => line.includes("REVIEW CHANGES  /  Model: test/model")));
  assert.ok(lines.some((line) => line.includes("Pulse interval:")));
  press(KEY.esc);
  assert.ok(!frame().some((line) => line.includes("REVIEW CHANGES")));
  press("s", KEY.enter);
  assert.deepEqual(await pending, {
    action: "save",
    config: { base: "guided", overrides: { telemetryInterval: 4, compaction: "freehand" } },
    confirmed: true,
  });
  assert.deepEqual(PRESETS, library);
});

test("Del returns a feature to its default and clears its edited mark; Tab keeps the other section", async () => {
  const { frame, press, pending } = open({
    start: { base: "freehand", overrides: { telemetryInterval: 16, promptMode: "raw" } },
  });
  assert.ok(frame().some((line) => line.includes("Pulse interval") && line.includes("* 16")));
  press(KEY.del);
  const after = frame();
  assert.ok(after.some((line) => line.includes("Pulse interval") && line.includes("8 · default")));
  assert.ok(!after.some((line) => line.includes("* 16")));
  press(KEY.tab);
  assert.ok(frame().some((line) => line.includes("Prompt style") && line.includes("* Raw")));
  press(KEY.del, KEY.backtab, "s");
  // Review notes that an empty-override exact config still shadows routing.
  assert.ok(frame().some((line) => line.includes("shadows routing rules")));
  press(KEY.enter);
  assert.deepEqual(await pending, { action: "save", config: { base: "freehand", overrides: {} }, confirmed: true });
});

test("Esc backs out of sub-views first; dirty Esc defaults to stay and discards only when chosen", async () => {
  const library = structuredClone(PRESETS);
  const { frame, press, pending } = open();
  press(KEY.enter);
  assert.ok(frame().some((line) => line.includes("ENTER A VALUE")));
  press("3", KEY.esc);
  assert.ok(!frame().some((line) => line.includes("ENTER A VALUE")));
  assert.ok(!frame().some((line) => line.includes("*")));
  press("p");
  assert.ok(frame().some((line) => line.includes("LOAD A PRESET INTO THE DRAFT")));
  press(KEY.escCsiU);
  assert.ok(!frame().some((line) => line.includes("LOAD A PRESET INTO THE DRAFT")));
  press(KEY.enter, "9", KEY.enter);
  assert.ok(frame().some((line) => line.includes("Pulse interval") && line.includes("* 9")));
  // Dirty Esc opens guard defaulting to Keep editing (stay).
  press(KEY.escCsiU);
  assert.ok(frame().some((line) => line.includes("UNSAVED CHANGES")));
  assert.ok(frame().some((line) => line.includes("› Keep editing (stay)")));
  // Pressing Enter keeps editing!
  press(KEY.enter);
  assert.ok(frame().some((line) => line.includes("Pulse interval") && line.includes("* 9")));
  // Choose "Discard changes & exit" (index 2).
  press(KEY.esc, KEY.down, KEY.down, KEY.enter);
  assert.deepEqual(await pending, { action: "cancel" });
  assert.deepEqual(PRESETS, library);
});

test("S with no unsaved changes stays open with a notice instead of silently closing", async () => {
  const { frame, session, press, pending } = open({ start: { base: "freehand", overrides: { telemetryInterval: 4 } } });
  press("s");
  assert.equal(session.result, undefined);
  assert.ok(frame().some((line) => line.includes("No unsaved changes to review.")));
  press(KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });
});

test("numeric entry accepts pasted multi-digit input, validates range/step, and stays open until valid", async () => {
  const { frame, press, pending } = open();
  press(KEY.down, KEY.enter, ...typed("7"), KEY.enter);
  assert.ok(frame().some((line) => line.includes("Enter 0–95 in steps of 5")));
  assert.ok(frame().some((line) => line.includes("ENTER A VALUE")));
  // Paste "65" as a single chunk (and bracketed paste also works).
  press(KEY.backspace, "\x1b[200~65\x1b[201~", KEY.enter);
  assert.ok(frame().some((line) => line.includes("Pressure threshold") && line.includes("* 65")));
  press("s", KEY.enter);
  assert.deepEqual(await pending, {
    action: "save",
    config: { base: "freehand", overrides: { pressureThreshold: 65 } },
    confirmed: true,
  });
});

test("arrow keys step a number by its step, stop at the range limit, and coalesced arrows move properly", async () => {
  const { frame, press, pending } = open({ start: { base: "freehand", overrides: { pressureThreshold: 95 } } });
  press(KEY.down, KEY.right);
  assert.ok(frame().some((line) => line.includes("Pressure threshold") && line.includes("* 95")));
  // Coalesced left+left+right in one PTY chunk.
  press(`${KEY.left}${KEY.left}${KEY.right}`);
  assert.ok(frame().some((line) => line.includes("Pressure threshold") && line.includes("* 90")));
  press("s", KEY.enter);
  assert.deepEqual(await pending, {
    action: "save",
    config: { base: "freehand", overrides: { pressureThreshold: 90 } },
    confirmed: true,
  });
});

test("bracketed paste (even split across chunks) and unknown CSI/Alt sequences never trigger list shortcuts or cancel", async () => {
  const { frame, session, press, pending } = open({ start: { base: "freehand", overrides: { telemetryInterval: 4 } } });
  // Split bracketed paste containing s, c, x, p and Esc-like content.
  press("\x1b[200~sc", "xp\x1b[201~");
  // Plain multi-char chunk without brackets also treated as paste in list mode.
  press("scxp");
  // Alt+x and unknown CSI sequence are no-ops, never Escape.
  press("\x1bx", "\x1b[1;5C", "\x1b[999~");
  assert.equal(session.result, undefined);
  assert.ok(frame().some((line) => line.includes("Pulse interval") && line.includes("* 4")));
  press(KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });
});

test("unrecognized enum value stays preserved (-1) without false current highlight until explicitly replaced", async () => {
  const start = { base: "freehand", overrides: { compaction: "future-mode" } };
  const { frame, press, pending } = open({ start });
  press(KEY.down, KEY.down);
  let lines = frame();
  assert.ok(lines.some((line) => line.includes("future-mode (unrecognized)")));
  const detailText = lines.map((l) => (l.includes("│") ? l.split("│")[1].trim() : l)).join(" ");
  assert.ok(detailText.includes('Unrecognized saved value "future-mode"'), detailText);
  // Left/right refuses to silently clobber unknown value.
  press(KEY.right);
  assert.ok(frame().some((line) => line.includes("future-mode (unrecognized)")));
  // Enter opens choices with NO "current" marker; Esc preserves raw value.
  press(KEY.enter);
  lines = frame();
  assert.ok(lines.some((line) => line.includes("Unrecognized saved value: future-mode")));
  assert.ok(!lines.some((line) => /\bcurrent\b/.test(line)));
  press(KEY.esc, KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });

  // Explicit choice replaces the unrecognized value.
  const replaced = open({ start });
  replaced.press(KEY.down, KEY.down, KEY.enter, KEY.down, KEY.enter, "s", KEY.enter);
  assert.deepEqual(await replaced.pending, {
    action: "save",
    config: { base: "freehand", overrides: { compaction: "native" } },
    confirmed: true,
  });
});

test("search mode (/) isolates typing from shortcuts and jumps directly across sections", async () => {
  const { frame, session, press, pending } = open();
  press("/", "p", "r", "o", "m", "p", "t");
  // Typing 'p' and 's' inside search must NOT open presets or review.
  press(" ", "s");
  assert.equal(session.result, undefined);
  assert.ok(frame().some((line) => line.includes("SEARCH SETTINGS: prompt s")));
  assert.ok(frame().some((line) => line.includes("Prompt style")));
  press(KEY.enter);
  assert.ok(frame().some((line) => line.includes("Telemetry & display  /  [Prompt]")));
  assert.ok(frame().some((line) => line.includes("› Prompt style")));
  press(KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });
});

test("P focuses the currently loaded preset and dirty-guards overwriting unsaved edits (default stay)", async () => {
  const { frame, press, pending } = open();
  // Load Portable · saved (index 1).
  press("p", KEY.down, KEY.enter);
  // Make an edit, then open P again -> focus starts on Portable · saved!
  press(KEY.enter, "4", KEY.enter, "p");
  assert.ok(frame().some((line) => line.includes("› Portable · saved")));
  // Try switching to Balanced · built-in (index 0) -> dirty guard defaults to Keep current draft.
  press(KEY.up, KEY.enter);
  assert.ok(frame().some((line) => line.includes("UNSAVED DRAFT CHANGES")));
  assert.ok(frame().some((line) => line.includes("› Keep current draft (stay)")));
  press(KEY.enter);
  assert.ok(frame().some((line) => line.includes("Pulse interval") && line.includes("* 4")));
  // Now explicitly replace draft.
  press("p", KEY.up, KEY.enter, KEY.down, KEY.enter);
  assert.ok(frame().some((line) => line.includes("Based on balanced · loaded Balanced · built-in")));
  press("s", KEY.enter);
  assert.deepEqual(await pending, { action: "save", config: { base: "balanced", overrides: {} }, confirmed: true });
});

test("terminals smaller than 40x12 show a compact resize-or-Esc frame and Esc still cancels cleanly", async () => {
  const { frame, resize, press, pending } = open({}, { width: 20, rows: 5 });
  const lines = frame(20);
  assert.ok(lines.length <= 5);
  assert.ok(lines.some((line) => line.includes("Terminal too small")));
  // Resize back to normal works seamlessly; shrink again and Esc cancels.
  resize(100, 30);
  assert.ok(frame(100).some((line) => line.includes("FREEHAND SETTINGS  /  Model: test/model")));
  resize(20, 5);
  assert.ok(frame(20).length <= 5);
  press(KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });
});

test("readOnlyReason blocks mutations while still allowing navigation, search, detail view and Esc", async () => {
  const { frame, session, press, pending } = open({ readOnlyReason: "Native settings unavailable" });
  assert.ok(frame().some((line) => line.includes("Read-only: Native settings unavailable")));
  press(KEY.right, "s", "p", "x", "c");
  assert.equal(session.result, undefined);
  press(KEY.down, "?");
  assert.ok(frame().some((line) => line.includes("DETAILS  /  Pressure threshold")));
  press(KEY.esc, KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });
});

test("C copies the draft as a portable snapshot, separate from saving, and only when the host supports it", async () => {
  const start = { base: "freehand", overrides: { telemetryInterval: 4 } };
  const copy = open({ start });
  copy.press("c");
  assert.deepEqual(await copy.pending, { action: "snapshot", config: start });
  const plain = open({ start, supportsSnapshot: false });
  plain.press("c");
  assert.equal(plain.session.result, undefined);
  plain.press(KEY.esc);
  assert.deepEqual(await plain.pending, { action: "cancel" });
});

test("X removes the exact config, so Review saves an empty config and the status shows routing then stock", async () => {
  const { frame, press, pending } = open({ start: { base: "freehand", overrides: { telemetryInterval: 4 } } });
  press("x");
  const text = frame().join("\n");
  assert.ok(text.includes("No exact config · Models/Agents rules, then stock OMP"));
  assert.ok(
    text.includes("New-draft seed: freehand"),
    "the displayed rows are the unsaved draft seed, not effective routing",
  );
  assert.ok(!text.includes("Inherits defaults"));
  press("s", KEY.enter);
  assert.deepEqual(await pending, { action: "save", config: undefined, confirmed: true });
});

test("loading Full OMP shows no feature rows, and Review saves the stock choice", async () => {
  const { frame, press, pending } = open();
  press("p", KEY.down, KEY.down, KEY.enter);
  assert.ok(frame().some((line) => line.includes("Full OMP uses no Freehand feature overrides.")));
  press("s", KEY.enter);
  assert.deepEqual(await pending, { action: "save", config: "stock", confirmed: true });
});

test("without a custom UI the editor opens nothing, so the native menus stay in charge", async () => {
  assert.equal(await openConfigEditor(undefined, editorOptions()), undefined);
  assert.equal(
    await openConfigEditor({ hasUI: true, ui: { select: async () => undefined } }, editorOptions()),
    undefined,
  );
  assert.equal(await openConfigEditor({ hasUI: true, ui: {} }, editorOptions()), undefined);
});

test("Ctrl+S reviews the highlighted choice without leaving the picker first", async () => {
  const { frame, press, session, pending } = open();
  assert.match(frame().join("\n"), /Ctrl\+S Review & save/);
  press(KEY.down, KEY.down, KEY.enter, KEY.down);
  assert.match(frame().join("\n"), /Ctrl\+S Review & save/);
  press("\x1b[115;5u");
  assert.match(frame().join("\n"), /REVIEW CHANGES/);
  press("\x13");
  assert.equal(session.result, undefined, "repeating Ctrl+S does not confirm the review");
  press(KEY.enter);
  assert.deepEqual(await pending, {
    action: "save",
    config: { base: "freehand", overrides: { compaction: "native" } },
    confirmed: true,
  });
});

test("Ctrl+S validates numeric input, then reviews the corrected value without saving", async () => {
  const { frame, press, session, pending } = open();
  press(KEY.enter, "0", "\x13");
  assert.match(frame().join("\n"), /Enter 1–128 in steps of 1/);
  assert.doesNotMatch(frame().join("\n"), /REVIEW CHANGES/);
  press(KEY.del, "9", "\x13");
  assert.match(frame().join("\n"), /REVIEW CHANGES/);
  assert.equal(session.result, undefined);
  press(KEY.esc);
  assert.match(frame().join("\n"), /Unsaved changes/);
  press("\x13", KEY.enter);
  assert.deepEqual(await pending, {
    action: "save",
    config: { base: "freehand", overrides: { telemetryInterval: 9 } },
    confirmed: true,
  });
});

test("Ctrl+S cannot save a clean or read-only config, or trigger from a paste", () => {
  const clean = open();
  clean.press("\x13");
  assert.match(clean.frame().join("\n"), /No unsaved changes to review/);
  clean.press(KEY.right, "\x1b[200~\x13\x1b[201~");
  assert.doesNotMatch(clean.frame().join("\n"), /REVIEW CHANGES/);
  clean.press("\x13");
  assert.match(clean.frame().join("\n"), /REVIEW CHANGES/);
  const readOnly = open({ readOnlyReason: "Native settings unavailable" });
  readOnly.press("\x13");
  assert.match(readOnly.frame().join("\n"), /Read-only: Native settings unavailable/);
  assert.doesNotMatch(readOnly.frame().join("\n"), /REVIEW CHANGES/);
});

test("terminal input parser and visual width helpers handle split paste, coalesced keys and wide glyphs", () => {
  const parse = createTerminalInputParser();
  assert.deepEqual(parse("\x1b[200~hello"), []);
  assert.deepEqual(parse(" world\x1b[201~"), [{ kind: "paste", text: "hello world" }]);
  assert.deepEqual(tokenizeTerminalInput("\x1b[A\x1b[B\x1b[27u"), [
    { kind: "key", key: "up" },
    { kind: "key", key: "down" },
    { kind: "key", key: "escape" },
  ]);
  assert.deepEqual(tokenizeTerminalInput("\x1b[1;5D\x1bx"), [{ kind: "noop" }, { kind: "noop" }]);
  assert.equal(visibleTextWidth("abc"), 3);
  assert.equal(visibleTextWidth("漢字"), 4);
});

test("the real preset sections navigate to a Reminders section showing the guided base policy", async () => {
  const { frame, press, pending } = open({
    sections: PRESET_SECTIONS,
    field: (key) => configEditorField(key, { base: "guided", overrides: {} }),
    start: { base: "guided", overrides: {} },
  });
  // Filtered preset sections: Tools, Context editing, Compaction, Telemetry, Reminders, OMP behavior.
  press(KEY.tab, KEY.tab, KEY.tab, KEY.tab);
  let lines = frame();
  assert.ok(
    lines.some((line) => line.includes("[Reminders]")),
    lines.join("\n"),
  );
  assert.ok(
    lines.some((line) => line.includes("› Progress updates") && line.includes("On · default")),
    lines.join("\n"),
  );
  press(KEY.down, KEY.down, KEY.down, KEY.down);
  lines = frame();
  assert.ok(
    lines.some((line) => line.includes("› Context reminders") && line.includes("Adaptive · default")),
    lines.join("\n"),
  );
  press(KEY.down);
  lines = frame();
  assert.ok(
    lines.some((line) => line.includes("› Context reminder interval") && line.includes("16 · default")),
    lines.join("\n"),
  );
  press(KEY.tab);
  lines = frame();
  assert.ok(
    lines.some((line) => line.includes("[OMP behavior]")),
    lines.join("\n"),
  );
  press(KEY.esc);
  assert.deepEqual(await pending, { action: "cancel" });
});

test("pressing Escape when the terminal is too small opens dirty confirmation instead of dropping unsaved changes", async () => {
  const { pending, press, frame } = open({
    sections: PRESET_SECTIONS,
    field: (key) => configEditorField(key, { base: "freehand-omp", overrides: {} }),
    start: { base: "freehand-omp", overrides: {} },
  });
  press(KEY.right);
  // Render at an under-minimum width so lastTooSmall becomes true.
  const tiny = frame(20);
  assert.ok(tiny.some((line) => line.includes("Terminal too small")));
  // Pressing Esc while too small must not discard the dirty draft.
  press(KEY.esc);
  const widened = frame(100);
  assert.ok(
    widened.some((line) => line.includes("Discard changes & exit")),
    widened.join("\n"),
  );
  // Confirm discard to close cleanly.
  press(KEY.down, KEY.down, KEY.enter);
  assert.deepEqual(await pending, { action: "cancel" });
});
