import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import freehand from "../src/core.ts";
import { validateProfile, normalizeUsage } from "../src/common.ts";
import { historySearch, contextGroups, outputDiscovery, eligible } from "../src/context.ts";
import { prepareCatalog, prepareSelectedTactics } from "../src/prompt.ts";
import { resourceLedger, usageFrom } from "../src/resources.ts";
import { operationHelp } from "../src/capabilities.ts";
import { usage, legacy, temp, sample, host } from "./helpers/freehand-host.mjs";

test("legacy standalone fixture is unchanged", () => {
  const fixture = fs.readFileSync(new URL("./fixtures/legacy-standalone.ts", import.meta.url));
  const digest = createHash("sha256").update(fixture).digest("hex");
  assert.equal(digest, "1cd025b70f31d3e065ea8c19943db90c65560d89eceacd19ad00991a88015726");
});

test("parity with the legacy standalone: profiles, help, history, groups, output, prompts, usage", async (t) => {
  const d = temp(t),
    p = path.join(d, "baseline.ts");
  fs.writeFileSync(
    p,
    fs.readFileSync(new URL("./fixtures/legacy-standalone.ts", import.meta.url), "utf8") +
      "\nexport {validateProfile,normalizeUsage,prepareCatalog,prepareSelectedTactics,operationHelp,historySearch,contextGroups,outputDiscovery,usageFrom,resourceLedger};\n",
  );
  const old = await import(pathToFileURL(p));
  assert.deepEqual(validateProfile(legacy), old.validateProfile(legacy));
  for (const u of [
    undefined,
    {},
    usage(),
    { input: 1 },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  ])
    assert.deepEqual(normalizeUsage(u), old.normalizeUsage(u));
  const b = sample();
  assert.deepEqual(historySearch(b, "[abc]", 0), old.historySearch(b, "[abc]", 0));
  const active = b.filter((x) => x.message?.role === "toolResult").map((x) => x.message);
  const s = {
    active,
    layout: { messageCount: b.length, positions: new Map(active.map((x, i) => [x.toolCallId, [i]])) },
  };
  assert.deepEqual(
    contextGroups(s, b, new Map(), "turn", undefined, 0),
    old.contextGroups(s, b, new Map(), "turn", undefined, 0),
  );
  assert.deepEqual(outputDiscovery(s, b, "a", undefined), old.outputDiscovery(s, b, "a", undefined));
  const ctxHelp = operationHelp("context"),
    oldCtxHelp = old.operationHelp("context");
  assert.equal(ctxHelp.topic, oldCtxHelp.topic);
  assert.deepEqual(
    { ...ctxHelp.actions, drop: oldCtxHelp.actions.drop, restore: oldCtxHelp.actions.restore },
    oldCtxHelp.actions,
  );
  assert.match(ctxHelp.actions.drop, /ids/);
  assert.match(ctxHelp.actions.drop, /1–100 exact eligible/);
  assert.match(ctxHelp.actions.restore, /1–100/);
  assert.deepEqual(usageFrom(b), old.usageFrom(b));
  for (const m of ["normal", "minimal", "freehand", "raw"]) {
    for (const p of [["base"], ["You are a coding agent working in OMP.\nFreehand native-minimal template v30."]])
      assert.deepEqual(prepareSelectedTactics(p, m), old.prepareSelectedTactics(p, m));
  }
  const skills = [{ name: "foo", description: "detailed explanation that is long enough to compress ".repeat(12) }];
  const base = [`<skills>\nfoo: ${skills[0].description.trim()}\n</skills>`];
  assert.deepEqual(prepareCatalog(base, skills), old.prepareCatalog(base, skills));
});

test("standalone bundle and core both leave an unassigned native inherit session on stock OMP", async (t) => {
  const { buildStandalone } = await import("../scripts/build-standalone.mjs");
  const standalone = (await import(pathToFileURL(buildStandalone(path.join(temp(t), "omp-freehand.ts"))).href)).default;
  for (const factory of [standalone, freehand]) {
    const h = await host(t, { factory, native: true, config: { preset: "inherit" } });
    assert.equal(h.tools.freehand_context, undefined);
    assert.equal(h.sets, 0);
    assert.deepEqual(await h.prep(["base"]), undefined);
    assert.match(await h.run("status"), /stock OMP for this session/);
  }
});
