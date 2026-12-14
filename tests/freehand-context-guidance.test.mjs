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
