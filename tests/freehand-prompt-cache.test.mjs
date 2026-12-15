import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { prepareSelectedTactics } from "../src/prompt.ts";
import { cachedPrompt, promptCacheKey, promptCacheMatches } from "../src/perf.ts";
import { stockPrompt } from "./fixtures/prompt-descriptive.ts";
import { model, host, j } from "./helpers/freehand-host.mjs";

test("exact prompt cache hit, detects base text or promptMode changes", () => {
  let n = 0;
  const s = { promptMode: "minimal" },
    b = [stockPrompt];
  const go = () =>
    cachedPrompt(s, b, () => {
      n++;
      return { tactics: prepareSelectedTactics(b, s.promptMode), report: {} };
    });
  const first = go();
  assert.deepEqual(go(), first);
  assert.equal(n, 1);
  assert.equal(first.tactics.report.status, "prepared");
  assert.equal(s.perf.promptHits, 1);
  assert.equal(s.perf.promptMisses, 1);
  b[0] += "!";
  go();
  assert.equal(n, 2);
  assert.equal(s.perf.promptMisses, 2);
  s.promptMode = "raw";
  go();
  assert.equal(n, 3);
  assert.equal(s.perf.promptMisses, 3);
});

test("cache copies aliased host arrays and promptCache=false bypasses", () => {
  const s = { promptMode: "normal" },
    b = ["original"];
  const first = cachedPrompt(s, b, () => ({ tactics: { blocks: b } }));
  const second = cachedPrompt(s, b, () => ({ tactics: { blocks: b } }));
  assert.equal(second, first);
  assert.equal(s.perf.promptHits, 1);
  assert.equal(s.perf.promptMisses, 1);
  b[0] = "modified";
  assert.equal(first.tactics.blocks[0], "original");
  s.uiPrefs = { promptCache: false };
  const bypass = cachedPrompt(s, b, () => ({ tactics: { blocks: b } }));
  assert.equal(bypass.tactics.blocks[0], "modified");
  assert.equal(s.promptCache, undefined);
  assert.equal(s.perf.promptBypasses, 1);
  assert.equal(s.perf.promptMisses, 1);
});

test("promptCacheKey and promptCacheMatches compare base text and promptMode", () => {
  const base = [stockPrompt];
  const key = promptCacheKey(base, "minimal");
  assert.deepEqual(key, promptCacheKey([stockPrompt], "minimal"));
  assert.equal(promptCacheMatches(key, promptCacheKey([stockPrompt], "minimal")), true);
  assert.equal(promptCacheMatches(key, promptCacheKey([`${stockPrompt}!`], "minimal")), false);
  assert.equal(promptCacheMatches(key, promptCacheKey(base, "raw")), false);
});

test("same prompt produces identical text and cache hit counter", async (t) => {
  const h = await host(t, {
    config: { customPresets: "mini=native+promptMode:minimal", agents: "main=mini" },
  });
  const a = await h.prep(["a"]),
    b = await h.prep(["a"]);
  assert.deepEqual(a, b);
  let p = j(await h.run("perf"));
  assert.equal(p.counters.promptHits, 1);
  assert.equal(p.counters.promptMisses, 1);
  await h.prep(["b"]);
  p = j(await h.run("perf"));
  assert.equal(p.counters.promptMisses, 2);
});

test("descriptive prompt preserves OMP-rendered skills and still strips the stock footer", async (t) => {
  const adapter = () => ({
    async sync(_ctx, state) {
      return { available: true, applied: state.promptTemplate ? ["systemPromptTemplates"] : [], cleared: [] };
    },
    async clear() {
      return [];
    },
    async resolveTranscript(ctx) {
      const file = path.join(ctx.cwd, "native-local", "freehand-transcript.json");
      return { path: file, location: "native", address: "local://freehand-transcript.json", root: path.dirname(file) };
    },
  });
  const h = await host(t, {
    config: { agents: "main=freehand-core", memoryMode: "native" },
    nativeAdapter: adapter,
  });
  // What OMP renders from the native template: the baked body, then the skills loop.
  const body = fs
    .readFileSync(path.join(h.dir, "native-local", "freehand-system-prompt.md"), "utf8")
    .split("{%")[0]
    .trim();
  const footer = "<critical>\n- Each response MUST advance the task; completion only stopping condition.\n</critical>";
  const out = (
    await h.prep([
      `${body}\n<skills>\n- alpha: Alpha skill\n</skills>`,
      `<project-context>\n<workstation>\n- OS: test\n</workstation>\n</project-context>\n\n${footer}`,
    ])
  ).systemPrompt.join("\n");
  assert.doesNotMatch(out, /Each response MUST advance/);
  assert.match(out, /<workstation>/);
  assert.match(out, /alpha/);
});

test("descriptive template registers one exact pattern, follows model changes, and clears when descriptive ends", async (t) => {
  const syncs = [];
  const adapter = () => ({
    async sync(_ctx, state) {
      syncs.push(state);
      return { available: true, applied: state.promptTemplate ? ["systemPromptTemplates"] : [], cleared: [] };
    },
    async clear() {
      return [];
    },
    async resolveTranscript(ctx) {
      const file = path.join(ctx.cwd, "native-local", "freehand-transcript.json");
      return { path: file, location: "native", address: "local://freehand-transcript.json", root: path.dirname(file) };
    },
  });
  const h = await host(t, {
    config: { agents: "main=freehand-core", memoryMode: "native" },
    nativeAdapter: adapter,
  });
  assert.equal(syncs.at(-1).promptTemplate.pattern, "test/model");
  const file = path.join(h.dir, "native-local", "freehand-system-prompt.md");
  assert.ok(fs.existsSync(file), "template written before the profile applies");
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /^You are a coding agent running in OMP\./);
  assert.match(text, /\{% for skill in skills %\}/);
  assert.match(await h.run("status"), /promptRouting=native template \(test\/model\)/);
  h.ctx.model = { ...model, id: "other" };
  await h.prep();
  assert.equal(syncs.at(-1).promptTemplate.pattern, "test/other");
  assert.match(await h.run("status"), /native template \(test\/other\)/);
  await h.run("prompt normal");
  assert.equal(syncs.at(-1).promptTemplate, null);
  assert.match(await h.run("status"), /per-turn replacement \(promptMode=normal\)/);
});

test("compaction freehand/last-resort map to session-only native overrides; native clears them", async (t) => {
  const syncs = [];
  const adapter = () => ({
    async sync(_ctx, state) {
      syncs.push(state);
      return { available: true, applied: [], cleared: [] };
    },
    async clear() {
      return [];
    },
    async resolveTranscript() {
      return { path: "unused", location: "temp", address: "unused", root: null };
    },
  });
  const h = await host(t, { config: { agents: "main=freehand" }, nativeAdapter: adapter });
  const last = syncs.at(-1);
  assert.equal(last.compactionMode, "freehand");
  assert.equal(last.compactionReserve, 95);
  assert.equal(last.reminders, "off");
  assert.equal(last.ttsr, "off");
  assert.equal(last.intentTracing, "off");
  assert.equal(last.bashOutput, "raw");
  assert.equal(last.autoPrune, "native");
  assert.equal(last.profile, "bash");
  assert.equal(h.events.session_before_compact, undefined);
  await h.run("compaction native");
  assert.equal(syncs.at(-1).compactionMode, "native");
  await h.run("compaction last-resort");
  assert.equal(syncs.at(-1).compactionMode, "last-resort");
  await h.run("compaction freehand");
  assert.equal(syncs.at(-1).compactionMode, "freehand");
  await h.run("compaction reserve 90");
  assert.equal(syncs.at(-1).compactionReserve, 90);
  await h.events.session_shutdown({}, h.ctx);
});

test("freehand-omp keeps the stock skill listing untouched", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand-omp" } });
  const prompt = (await h.prep([stockPrompt])).systemPrompt.join("\n");
  assert.match(prompt, /# Skills & Rules/);
  assert.match(prompt, /- review: Reviews code changes/);
  assert.doesNotMatch(prompt, /Skill catalog:|freehand_context action=skills/);
});

test("prompt action reports the descriptive preparation", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand-core" } });
  await h.prep([stockPrompt]);
  const viaCommand = j(await h.run("prompt"));
  assert.deepEqual(j(await h.execute({ action: "prompt" })), viaCommand);
  assert.equal(viaCommand.mode, "descriptive");
  await h.prep(["unrecognized template"]);
  const fallback = j(await h.run("prompt"));
  assert.equal(fallback.status, "native-prompt-not-found");
  assert.deepEqual(j(await h.execute({ action: "prompt" })), fallback);
});
