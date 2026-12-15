import assert from "node:assert/strict";
import test from "node:test";
import { host } from "./helpers/freehand-host.mjs";
import { stockPrompt } from "./fixtures/prompt-descriptive.ts";

// The preset is routed to the main agent; extra fields become its custom overrides,
// since a routed preset wins for the fields it defines.
const promptText = async (t, { preset, ...overrides }) => {
  const extra = Object.entries(overrides).map(([key, value]) => `+${key}:${value}`);
  const config = extra.length
    ? { customPresets: `probe=${preset}${extra.join("")}`, agents: "main=probe" }
    : { agents: `main=${preset}` };
  const h = await host(t, { config });
  const prompt = await h.prep([stockPrompt]);
  return { h, text: prompt.systemPrompt.join("\n") };
};

test("freehand file-only guidance names the transcript file and never leaks the hidden tool", async (t) => {
  const { h, text } = await promptText(t, { preset: "freehand" });
  assert(!h.selection.includes("freehand_context"), "the file-only preset does not expose the tool");
  assert.match(text, /Context hygiene is the model's job/);
  assert.match(text, /shorten or drop stale tool results in the transcript file in one batch/);
  const { path } = JSON.parse(await h.run("transcript"));
  assert.ok(text.includes(path), "the guidance names the actual transcript file");
  assert.match(text, /edits apply before the next request/);
  assert.doesNotMatch(text, /freehand_context/, "no hidden-tool instructions anywhere in the prompt");
  assert.doesNotMatch(text, /action="(?:inspect|drop|shorten|recall)"/);
  assert.doesNotMatch(text, /clean stale tool output in one batch/);
  assert.match(
    text,
    /- review: Reviews code changes for correctness/,
    "descriptions stay when the search tool is hidden",
  );
});

test("freehand-core and freehand-omp explain the freehand_context cleanup actions", async (t) => {
  for (const preset of ["freehand-core", "freehand-omp"]) {
    const { h, text } = await promptText(t, { preset });
    assert(h.selection.includes("freehand_context"), `${preset} exposes the tool`);
    assert.match(text, /Context hygiene is the model's job/, preset);
    assert.match(text, /clean stale tool output in one batch/, preset);
    assert.match(text, /freehand_context\(action="inspect"\)/, preset);
    assert.match(text, /freehand_context\(action="drop", ids=\["<exact id>"\]\) only for strict stale IDs/, preset);
    assert.match(text, /freehand_context\(action="shorten", id="<exact id>", summary="<faithful summary>"\)/, preset);
    assert.match(text, /freehand_context\(action="recall", id="<exact id>"\)/, preset);
    assert.doesNotMatch(text, /shorten or drop stale tool results in the transcript file in one batch/, preset);
  }
});

test("explicit cues off removes context hygiene guidance for all three presets", async (t) => {
  for (const preset of ["freehand", "freehand-core", "freehand-omp"]) {
    const { text } = await promptText(t, { preset, cues: "off" });
    assert.doesNotMatch(text, /Context hygiene is the model's job/, preset);
    assert.doesNotMatch(text, /clean stale tool output in one batch/, preset);
    assert.doesNotMatch(text, /shorten or drop stale tool results in the transcript file/, preset);
    if (preset === "freehand") assert.doesNotMatch(text, /freehand_context/, preset);
  }
});

test("unchained sends no context hygiene guidance and no tool instructions", async (t) => {
  const { h, text } = await promptText(t, { preset: "unchained" });
  assert(!h.selection.includes("freehand_context"));
  assert.doesNotMatch(text, /Context hygiene is the model's job/);
  assert.doesNotMatch(text, /stale tool (?:output|results) in one batch/);
  assert.doesNotMatch(text, /freehand_context/);
});

const commandModeAdapter = (toolsCommands) => () => ({
  async sync() {
    return { available: true, applied: [], cleared: [] };
  },
  async clear() {
    return [];
  },
  async resolveTranscript() {
    return { path: "unused", location: "temp", address: "unused", root: null };
  },
  async ompSetting(_ctx, key) {
    return key === "toolsCommands" ? toolsCommands : null;
  },
});

test("registered tool description is CLI-friendly and documents JSON inspect results", async (t) => {
  const h = await host(t);
  const description = h.tools.freehand_context.description;
  assert.match(description, /freehand_context inspect --level compact/);
  assert.match(description, /freehand_context drop --ids/);
  assert.match(description, /results\[\]/);
  assert.match(description, /shortId/);
  assert.match(description, /pageSize/);
  assert.match(description, /level="compact"/);
  assert.match(description, /jq/);
  assert.match(description, /action\b/, "still explains native tool action parameters");
  assert.doesNotMatch(description, /freehand_context\(action=/, "no tool-call-only wrapper in CLI help text");
});

test("help documents inspect JSON, shortId prefixes, and jq filtering", async (t) => {
  const h = await host(t);
  const overview = JSON.parse(await h.execute({ action: "help" }));
  assert.match(overview.note, /shortId/);
  assert.match(overview.note, /pageSize/);
  assert.match(overview.note, /level="compact"/);
  assert.match(overview.note, /\.results\[\]/);
  assert.match(overview.note, /jq/);
  const inspect = JSON.parse(await h.execute({ action: "help", query: "inspect" }));
  assert.equal(inspect.topic, "context");
  assert.equal(inspect.action, "inspect");
  assert.match(inspect.usage, /shortId/);
  assert.match(inspect.usage, /pageSize/);
  assert.match(inspect.usage, /level="compact"/);
  assert.match(inspect.usage, /\.results\[\]/);
  assert.match(inspect.usage, /jq/);
  assert.match(inspect.usage, /freehand_context inspect --level compact/);
  const drop = JSON.parse(await h.execute({ action: "help", query: "drop" }));
  assert.equal(drop.action, "drop");
  assert.match(drop.usage, /shortId/);
  assert.match(drop.usage, /freehand_context drop --ids/);
});

test("command-mode guidance uses CLI syntax and mentions shortId and JSON results", async (t) => {
  const h = await host(t, {
    config: { discovery: "discoverable", agents: "main=freehand-core" },
    nativeAdapter: commandModeAdapter(true),
  });
  const text = (await h.prep([stockPrompt])).systemPrompt.join("\n");
  assert.match(text, /freehand_context inspect --level compact/);
  assert.match(text, /\.results\[\]/);
  assert.match(text, /shortId/);
  assert.match(text, /freehand_context drop --ids/);
  assert.match(text, /jq/);
  assert.doesNotMatch(text, /freehand_context\(action=/);
});
