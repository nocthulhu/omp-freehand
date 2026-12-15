import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import freehand from "../src/core.ts";
import { prepareCatalog, prepareSelectedTactics } from "../src/prompt.ts";
import { prepareCached, promptCacheKey } from "../src/perf.ts";
import { stockPrompt } from "./fixtures/prompt-descriptive.ts";
import { model, host, j } from "./helpers/freehand-host.mjs";

test("exact prompt cache hit, detects text or registry mutation", () => {
  let n = 0;
  const s = { promptMode: "minimal", skillMode: "catalog" },
    b = ["<skills>\nfoo: a detailed description here\n</skills>"],
    skills = [{ name: "foo", description: "a detailed description here" }];
  const go = () =>
    prepareCached(s, b, skills, () => {
      n++;
      const prepared = prepareCatalog(b, skills);
      return { prepared, tactics: prepareSelectedTactics(prepared.blocks, s.promptMode), report: {} };
    });
  assert.deepEqual(go(), go());
  assert.equal(n, 1);
  skills[0].description = "changed";
  go();
  assert.equal(n, 2);
  b[0] += "!";
  go();
  assert.equal(n, 3);
  s.promptMode = "raw";
  go();
  assert.equal(n, 4);
});

test("cache bounded and switchable, copies aliased host arrays", () => {
  const s = { promptMode: "normal", skillMode: "full" },
    b = ["original"];
  const a = prepareCached(s, b, null, () => ({ prepared: { blocks: b }, tactics: { blocks: b } }));
  b[0] = "modified";
  assert.equal(a.tactics.blocks[0], "original");
  assert.equal(promptCacheKey(["x".repeat(524289)], [], "normal", "full"), null);
  s.uiPrefs = { promptCache: false };
  prepareCached(s, b, [], () => ({ prepared: { blocks: b }, tactics: { blocks: b } }));
  assert.equal(s.promptCache, undefined);
});

test("same prompt produces identical text and cache hit counter", async (t) => {
  const h = await host(t, {
    config: { customPresets: "mini=native+promptMode:minimal+skillMode:catalog", agents: "main=mini" },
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

test("descriptive prompt accepts host Skill objects in ctx.skills and still strips the stock footer", async (t) => {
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
  h.ctx.skills = [{ name: "alpha", description: "Alpha\nskill", filePath: "/s/alpha/SKILL.md", source: "user" }];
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
  assert.equal(last.skillMode, "catalog");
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

test("a cached skill catalog only recommends the context tool while it is available", async (t) => {
  const h = await host(t, { config: { agents: "main=balanced", cues: "off" } });
  const description = "Reviews code changes for correctness. ".repeat(8).trim();
  h.ctx.skills = [{ name: "review", description }];
  const base = [`<skills>\n- review: ${description}\n</skills>`];
  const prompt = async () => (await h.prep(base)).systemPrompt.join("\n");
  assert.match(await prompt(), /freehand_context action=skills/);
  await h.run("access file");
  const file = await prompt();
  assert.doesNotMatch(file, /freehand_context/);
  assert.doesNotMatch(file, /Skill catalog:/);
  assert.match(file, /- review: Reviews code changes for correctness\./);
  await h.run("access both");
  assert.match(await prompt(), /freehand_context action=skills/);
});

test("descriptive freehand-core exposes the skill descriptions it replaces with a search hint", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand-core" } });
  const prompt = await h.prep([stockPrompt]);
  assert.match(prompt.systemPrompt.join("\n"), /freehand_context action=skills/);
  const found = j(await h.execute({ action: "skills", query: "maintainability" }));
  assert.equal(found.status, "prepared");
  assert.equal(found.results[0].name, "review");
  assert.match(found.results[0].description, /Reviews code changes/);
  await h.prep(["unrecognized template"]);
  assert.equal(j(await h.execute({ action: "skills" })).total, 0);
});

test("freehand-omp keeps the stock skill listing when the host registry is empty", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand-omp" } });
  const prompt = (await h.prep([stockPrompt])).systemPrompt.join("\n");
  assert.match(prompt, /- review: Reviews code changes/);
  assert.doesNotMatch(prompt, /freehand_context action=skills/);
  const found = j(await h.execute({ action: "skills", query: "maintainability" }));
  assert.equal(found.status, "empty-skill-registry");
  assert.equal(found.total, 0);
  assert.deepEqual(found.results, []);
});

test("prepareCatalog keeps verified descriptions when the search tool is unavailable", () => {
  const description = "Reviews code changes for correctness. ".repeat(4).trim();
  const base = [`<skills>\n- review: ${description}\n</skills>`];
  const skills = [{ name: "review", description }];
  const prepared = prepareCatalog(base, skills, false);
  assert.equal(prepared.blocks, base, "returns the caller's blocks instead of a stripped copy");
  assert.match(prepared.blocks[0], /- review: Reviews code changes for correctness\./);
  assert.doesNotMatch(prepared.blocks[0], /Skill catalog:|freehand_context/);
  assert.equal(prepared.status, "search-tool-unavailable");
  assert.equal(prepared.rows.length, 1);
  assert.equal(prepared.diagnostics.matchedRows, 1);
});

test("prepareCatalog without a visible search tool still refuses unsafe input", () => {
  const description = "Reviews code changes for correctness. ".repeat(4).trim();
  const skills = [{ name: "review", description }];
  const ambiguous = [`<skills>\n- review: ${description}\n</skills>\n<skills>\n- review: ${description}\n</skills>`];
  const refused = prepareCatalog(ambiguous, skills, false);
  assert.equal(refused.blocks, ambiguous);
  assert.equal(refused.status, "ambiguous-xml-skill-block");
  const base = [`<skills>\n- review: ${description}\n</skills>`];
  const mismatch = prepareCatalog(base, [{ name: "review", description: "a different description" }], false);
  assert.equal(mismatch.blocks, base);
  assert.equal(mismatch.status, "no-verifiable-skill-rows");
});

test("descriptive prompt and skills actions report the descriptive preparation", async (t) => {
  const h = await host(t, { config: { agents: "main=freehand-core" } });
  await h.prep([stockPrompt]);
  const viaCommand = j(await h.run("prompt"));
  assert.deepEqual(j(await h.execute({ action: "prompt" })), viaCommand);
  assert.equal(viaCommand.mode, "descriptive");
  const skills = j(await h.execute({ action: "skills", query: "maintainability" }));
  assert.equal(skills.status, viaCommand.status);
  assert.equal(skills.results[0].name, "review");
  await h.prep(["unrecognized template"]);
  const fallback = j(await h.run("prompt"));
  assert.equal(fallback.status, "native-prompt-not-found");
  assert.deepEqual(j(await h.execute({ action: "prompt" })), fallback);
  const fallbackSkills = j(await h.execute({ action: "skills" }));
  assert.equal(fallbackSkills.status, fallback.status);
  assert.equal(fallbackSkills.total, 0);
});
