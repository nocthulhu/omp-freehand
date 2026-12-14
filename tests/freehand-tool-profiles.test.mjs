import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { resolvePreferences } from "../src/settings.ts";
import { model, host, j } from "./helpers/freehand-host.mjs";

test("preset off stays off, toolProfile=off is a floor, and presets never create an effort grant", async (t) => {
  assert.equal(resolvePreferences({ preset: "off", toolProfile: "native" }).profile, "off");
  assert.equal(resolvePreferences({ preset: "raw", toolProfile: "off" }).profile, "off");
  assert.equal(resolvePreferences({ preset: "autonomous" }).effortGrant, undefined);
  const h = await host(t, { config: { agents: "main=raw", toolProfile: "off" } });
  assert(!h.selection.includes("freehand_context"));
  assert.match(await h.run("status"), /preset=raw;/);
});

test("duplicate tool fails closed with selection unchanged", async (t) => {
  const h = await host(t, { duplicate: true });
  assert.equal(h.sets, 0);
  assert(!h.tools.freehand_context);
  assert.match(h.notifications.at(-1).x, /Duplicate/);
});

test("a stock model rule keeps this model off; switching models re-evaluates at the next prompt", async (t) => {
  const h = await host(t, { config: { agents: "main=raw", models: "*model*=stock" } });
  assert(!h.selection.includes("freehand_context"));
  assert.equal(await h.prep(), undefined);
  h.ctx.model = { ...model, id: "other" };
  assert((await h.prep()).systemPrompt.length > 0);
  assert(h.selection.includes("freehand_context"));
});

test("session effort grant cannot cross the model boundary", async (t) => {
  const h = await host(t);
  await h.run("effort high");
  assert.equal(j(await h.execute({ action: "effort" })).enabled, true);
  h.ctx.model = { ...model, id: "other" };
  assert.equal(j(await h.execute({ action: "effort" })).enabled, false);
});

test("effort exact user ceiling and native setter retained", async (t) => {
  const h = await host(t);
  assert.match(await h.execute({ action: "effort", level: "max" }), /off/);
  await h.run("effort high");
  assert.equal(j(await h.execute({ action: "effort", level: "max" })).changed, false);
  assert.equal(j(await h.execute({ action: "effort", level: "medium" })).changed, true);
  assert.equal(h.effort, "medium");
});

test("native tool narrowing, exact dynamic user grant and revoke", async (t) => {
  const h = await host(t);
  await h.run("tools bash");
  assert.deepEqual(h.selection, ["bash", "task", "recall", "freehand_context"]);
  await h.run("memory lean");
  assert.deepEqual(h.selection, ["bash", "task", "freehand_context"]);
  assert.equal(j(await h.execute({ action: "tools", id: "read" })).changed, false);
  await h.run("dynamic allow read");
  assert.equal(j(await h.execute({ action: "tools", id: "read" })).changed, true);
  assert(h.selection.includes("read"));
  await h.run("dynamic off");
  assert(!h.selection.includes("read"));
  await h.run("tools native");
  assert(h.selection.includes("task"));
});

test("session preset no new permission, native baseline preserved", async (t) => {
  const h = await host(t, { ui: true });
  await h.run("preset balanced");
  assert.match(await h.run("status"), /prompt=minimal/);
  assert.equal(j(await h.execute({ action: "effort" })).enabled, false);
  assert(h.selection.includes("task"));
});

test("freehand preset bound by a model rule gives shell-first file access; other models stay stock", async (t) => {
  const h = await host(t, {
    config: { agents: "main=stock", models: "test/model=freehand" },
  });
  assert.deepEqual(h.selection, ["bash", "task"]);
  const prompt = await h.prep();
  assert(!prompt.systemPrompt.some((b) => /Freehand is optional/.test(b)));
  h.ctx.model = { ...model, id: "other" };
  assert.equal(await h.prep(), undefined);
  assert(h.selection.includes("read"));
  assert(!h.selection.includes("freehand_context"));
});

test("notes-backed OMP compaction keeps its baseline tools without affecting native delegation", async (t) => {
  let notes = true;
  const h = await host(t, {
    config: { agents: "main=freehand", compaction: "native" },
    nativeAdapter: () => ({
      async ompFlag() {
        return notes;
      },
      async sync() {
        return { available: true, applied: [], cleared: [] };
      },
      async clear() {
        return [];
      },
      async resolveTranscript(ctx) {
        return { path: path.join(ctx.cwd, "t.json"), location: "temp", address: "unused", root: null };
      },
    }),
  });
  const needed = ["context_notes", "new_context", "read", "grep"];
  assert.deepEqual(h.selection, ["bash", "read", "grep", "task", "context_notes", "new_context"]);
  assert.ok(h.selection.includes("task"));
  assert.equal(j(await h.run("compaction")).nativeContext.configured, true);
  notes = false;
  await h.prep();
  assert.deepEqual(h.selection, ["bash", "task"]);
  notes = true;
  await h.prep();
  assert.ok(needed.every((t) => h.selection.includes(t)));
  await h.run("tools custom bash");
  assert.deepEqual(h.selection, ["bash"], "an explicit custom tool list is not widened");
});

test("memory visibility round-trips without losing the baseline in native tool access", async (t) => {
  const h = await host(t, { config: { customPresets: "lean=native+memoryMode:lean", agents: "main=lean" } });
  assert.ok(!h.selection.includes("recall"));
  await h.run("memory native");
  assert.ok(h.selection.includes("recall"));
  assert.ok(h.selection.includes("task"));
});

test("the shell-first preset preserves host session tools without retaining Bash-replaceable file tools", async (t) => {
  const h = await host(t, {
    config: { agents: "main=freehand" },
    nativeTools: ["bash", "task", "wait", "yield", "checkpoint", "rewind", "read", "write", "grep", "edit"],
  });
  assert.deepEqual(h.selection, ["bash", "task", "wait", "yield", "checkpoint", "rewind"]);
  const status = j(await h.run("tools"));
  assert.deepEqual(status.ompSessionTools, {
    coordination: ["task", "wait", "yield"],
    investigation: ["checkpoint", "rewind"],
    context: [],
  });
  const prompt = await h.prep();
  assert.match(
    prompt.systemPrompt.join("\n"),
    /coordination \(task, wait, yield\); investigation checkpoints \(checkpoint, rewind\)/,
  );
  const noTask = await host(t, {
    config: { agents: "main=freehand" },
    nativeTools: ["bash", "wait", "read", "write"],
  });
  assert.deepEqual(noTask.selection, ["bash", "wait"]);
  assert.doesNotMatch((await noTask.prep()).systemPrompt.join("\n"), /coordination \(task|checkpoint, rewind/);
});

test("effort control requires both parts of the model identity", async (t) => {
  const h = await host(t);
  for (const partial of [{ ...model, provider: "" }, { ...model, id: "" }, undefined]) {
    h.ctx.model = partial;
    assert.match(await h.run("effort high"), /No eligible concrete model/);
  }
  h.ctx.model = model;
  assert.equal(j(await h.execute({ action: "effort" })).enabled, false);
});
