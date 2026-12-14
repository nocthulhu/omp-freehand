import assert from "node:assert/strict";
import test from "node:test";
import { host, j } from "./helpers/freehand-host.mjs";

const pickApply = (options) => options.find((o) => o.startsWith("Apply staged changes"));
const pickCancel = (options) => options.find((o) => o.startsWith("Cancel"));
const pickRow = (name) => (options) => options.find((o) => o.includes(` ${name} — `));
const pickAction = (fragment) => (options) => options.find((o) => o.includes(fragment));
const sorted = (xs) => [...xs].sort();

// Mimic OMP late registration: the tool joins the live registry AND OMP's own
// active selection, without Freehand asking for it.
async function lateRegister(h, name) {
  h.pi.registerTool({ name, description: `${name} fixture`, parameters: {} });
  const registered = h.pi.getAllTools().map((t) => t.name);
  assert.ok(registered.includes(name), `${name} must be in the registry fixture`);
  if (!h.selection.includes(name)) await h.pi.setActiveTools([...h.selection, name]);
}

test("headless bare tools custom gives actionable syntax and changes nothing", async (t) => {
  const h = await host(t);
  const before = h.selection.slice();
  const sets = h.sets;
  const out = await h.run("tools custom");
  assert.match(out, /Headless syntax: \/freehand tools custom <comma-separated exact tool names>/);
  assert.deepEqual(h.selection, before);
  assert.equal(h.sets, sets);
});

test("custom menu toggles staged tools and Apply commits them session-only", async (t) => {
  const h = await host(t, { ui: true });
  h.queue.push(pickRow("read"), pickRow("edit"), pickApply);
  await h.run("tools custom");
  assert.equal(j(await h.run("tools")).profile, "custom");
  assert(!h.selection.includes("read"));
  assert(!h.selection.includes("edit"));
  assert(h.selection.includes("bash"));
  assert(h.selection.includes("freehand_context"));
  const status = j(await h.run("tools"));
  assert.deepEqual(
    sorted(status.customTools),
    sorted(["bash", "grep", "task", "context_notes", "new_context", "recall", "write"]),
  );
  // Hidden-by-custom baseline tools survive for later toggling.
  assert(status.baseline.includes("read") && status.baseline.includes("edit"));
});

test("custom menu Cancel discards staged toggles", async (t) => {
  const h = await host(t, { ui: true });
  const before = h.selection.slice();
  h.queue.push(pickRow("read"), pickCancel);
  const out = await h.run("tools custom");
  assert.match(out, /unchanged \(cancelled\)/);
  assert.deepEqual(h.selection, before);
  assert.notEqual(j(await h.run("tools")).profile, "custom");
});

test("custom menu rejects all-off Apply and keeps the selection", async (t) => {
  const h = await host(t, { ui: true });
  const before = h.selection.slice();
  h.queue.push(pickAction("Clear staged selection"), pickApply, pickCancel);
  await h.run("tools custom");
  assert.ok(
    h.notifications.some((n) => /All-off custom toolset is not allowed/.test(n.x)),
    "all-off must be refused explicitly",
  );
  assert.deepEqual(h.selection, before);
});

test("explicit comma list still works headless and empty list still fails closed", async (t) => {
  const h = await host(t);
  await h.run("tools custom bash,read");
  assert.deepEqual(h.selection, ["bash", "read", "freehand_context"]);
  const before = h.selection.slice();
  const out = await h.run("tools custom ,");
  assert.match(out, /Cannot change custom toolset/);
  assert.deepEqual(h.selection, before);
});

test("menu lists locked wait/yield, unavailable registry-only tools and freehand_context truthfully", async (t) => {
  const h = await host(t, {
    ui: true,
    nativeTools: ["bash", "read", "task", "wait", "yield", "recall"],
    toolSources: { mcp__regonly: "mcp" },
  });
  // Registry membership without OMP selection: must be listed, never activated.
  h.pi.registerTool({ name: "mcp__regonly", description: "fixture", parameters: {} });
  assert.ok(h.pi.getAllTools().some((x) => x.name === "mcp__regonly"));
  h.queue.push(pickRow("wait"), pickRow("mcp__regonly"), pickRow("freehand_context"), pickApply);
  await h.run("tools custom");
  const labels = h.dialogs.flatMap((d) => d.options ?? []);
  assert.ok(
    labels.some((o) => o.includes("wait —") && o.includes("locked on in the custom profile")),
    labels.join("\n"),
  );
  assert.ok(
    labels.some((o) => o.includes("mcp__regonly —") && o.includes("not in the OMP active selection")),
    labels.join("\n"),
  );
  assert.ok(
    labels.some((o) => o.includes("freehand_context —") && o.includes("Freehand-owned tool")),
    labels.join("\n"),
  );
  assert(h.selection.includes("wait") && h.selection.includes("yield"), "locked coordination tools stay on");
  assert(!h.selection.includes("mcp__regonly"), "registry-only MCP tool is not implicitly enabled");
});

test("menu shows memory tools as suppressed under memory lean", async (t) => {
  const h = await host(t, { ui: true });
  await h.run("memory lean");
  assert(!h.selection.includes("recall"));
  h.queue.push(pickRow("recall"), pickCancel);
  await h.run("tools custom");
  const labels = h.dialogs.flatMap((d) => d.options ?? []);
  assert.ok(
    labels.some((o) => o.includes("recall —") && o.includes("memory lean policy")),
    labels.join("\n"),
  );
  assert.ok(h.notifications.some((n) => /recall: suppressed by the independent memory lean policy/.test(n.x)));
});

test("menu initializes staged state from the existing custom selection", async (t) => {
  const h = await host(t, { ui: true });
  await h.run("tools custom bash,read");
  assert.deepEqual(h.selection, ["bash", "read", "freehand_context"]);
  h.queue.push(pickApply);
  await h.run("tools custom");
  assert.deepEqual(h.selection, ["bash", "read", "freehand_context"]);
  const menuTitles = h.dialogs.map((d) => d.title);
  assert.ok(
    menuTitles.some((x) => x.includes("2 staged")),
    menuTitles.join("\n"),
  );
});

test("late MCP registration survives native -> hybrid -> bash reapply", async (t) => {
  const h = await host(t, {
    nativeTools: ["read", "bash", "task"],
    toolSources: { mcp__late: "mcp" },
  });
  await h.run("tools hybrid");
  await lateRegister(h, "mcp__late", "mcp");
  await h.run("tools bash");
  assert(h.selection.includes("mcp__late"), "late MCP tool kept under bash");
  await h.run("tools native");
  assert(h.selection.includes("mcp__late"), "late MCP tool kept under native");
  await h.run("tools hybrid");
  assert(h.selection.includes("mcp__late"), "late MCP tool kept under hybrid");
});

test("late-start hybrid session retains a post-baseline MCP tool across reapply", async (t) => {
  // The published 1.0.1 live repro: startup profile is already freehand-core,
  // the MCP server connects afterwards, and /freehand tools hybrid reapply
  // must not drop the tool OMP added to the active selection.
  const h = await host(t, {
    config: { customPresets: "core_native=freehand-core+mcpMode:native", models: "*=core_native" },
    nativeTools: ["read", "bash", "edit", "task"],
    toolSources: { mcp__late: "mcp", ext__late: "extension", sdk__regonly: "sdk" },
  });
  await h.prep();
  assert(!h.selection.includes("mcp__late"));
  await lateRegister(h, "mcp__late", "mcp");
  await lateRegister(h, "ext__late", "extension");
  assert(h.selection.includes("mcp__late") && h.selection.includes("ext__late"), "host shows them active");
  // Registered-but-never-selected SDK tool: registry fixture matches, OMP did not select it.
  h.pi.registerTool({ name: "sdk__regonly", description: "fixture", parameters: {} });
  assert.ok(h.pi.getAllTools().some((x) => x.name === "sdk__regonly"));
  await h.run("tools hybrid");
  assert(h.selection.includes("mcp__late"), "MCP tool retained across hybrid reapply");
  assert(h.selection.includes("ext__late"), "extension tool retained across hybrid reapply");
  assert(!h.selection.includes("sdk__regonly"), "registered-only SDK tool is not activated");
  const status = j(await h.run("tools"));
  assert(!status.baseline.includes("sdk__regonly"));
  await h.run("tools bash");
  assert(h.selection.includes("mcp__late") && h.selection.includes("ext__late"), "retained under bash too");
});

test("menu syncs a late MCP tool into the baseline and can toggle it back on", async (t) => {
  const h = await host(t, {
    ui: true,
    config: { models: "*=freehand-core" },
    nativeTools: ["read", "bash", "task"],
    toolSources: { mcp__late: "mcp" },
  });
  await h.prep();
  await lateRegister(h, "mcp__late", "mcp");
  // Menu opened before any reapply: sync makes the tool selectable, staged
  // state starts from the active selection, toggling it off keeps the baseline.
  h.queue.push(pickRow("mcp__late"), pickApply);
  await h.run("tools custom");
  assert(!h.selection.includes("mcp__late"));
  let status = j(await h.run("tools"));
  assert(status.baseline.includes("mcp__late"), "baseline keeps the hidden-by-custom tool");
  h.queue.push(pickRow("mcp__late"), pickApply);
  await h.run("tools custom");
  assert(h.selection.includes("mcp__late"), "toggled back on from the stored baseline");
  status = j(await h.run("tools"));
  assert.equal(status.profile, "custom");
});

test("disconnected tools leave the baseline and cannot be re-selected", async (t) => {
  const h = await host(t, {
    nativeTools: ["bash", "read", "task", "wait"],
    toolSources: { mcp__late: "mcp" },
  });
  await h.run("tools custom bash,read");
  await lateRegister(h, "mcp__late", "mcp");
  await h.run("tools custom bash,read,task");
  assert(h.selection.includes("task"), "custom reapply syncs the late tool into the baseline");
  await h.run("tools custom bash,read,task,mcp__late");
  assert(h.selection.includes("mcp__late"));
  // MCP disconnect: registry and OMP active selection both lose the tool.
  delete h.tools.mcp__late;
  assert.ok(!h.pi.getAllTools().some((x) => x.name === "mcp__late"));
  await h.pi.setActiveTools(h.selection.filter((x) => x !== "mcp__late"));
  await h.run("tools custom bash,read,task");
  const status = j(await h.run("tools"));
  assert(!status.baseline.includes("mcp__late"), "disconnected tool removed from baseline");
  assert(!h.selection.includes("mcp__late"));
  const before = h.selection.slice();
  const out = await h.run("tools custom bash,mcp__late");
  assert.match(out, /Tools not in the native baseline: mcp__late/);
  assert.deepEqual(h.selection, before);
});

test("OMP-deselected visible tools leave the baseline and are not re-enabled", async (t) => {
  const h = await host(t, { nativeTools: ["bash", "read", "task"] });
  await h.run("tools hybrid");
  assert(h.selection.includes("read"));
  // OMP side removes read from its own selection while Freehand is hybrid.
  await h.pi.setActiveTools(h.selection.filter((x) => x !== "read"));
  await h.run("tools hybrid");
  assert(!h.selection.includes("read"));
  assert(!j(await h.run("tools")).baseline.includes("read"), "deselected tool leaves the baseline");
  await h.run("tools native");
  assert(!h.selection.includes("read"), "native switch does not resurrect it");
});

test("/freehand tools output advertises the custom menu and known registry tools", async (t) => {
  const h = await host(t, { toolSources: { mcp__known: "mcp" } });
  h.pi.registerTool({ name: "mcp__known", description: "fixture", parameters: {} });
  const status = j(await h.run("tools"));
  assert.match(status.customMenu, /\/freehand tools custom/);
  assert.ok(status.knownTools.includes("mcp__known"));
  assert.ok(status.knownTools.includes("freehand_context"));
});

test("revoking a dynamic grant does not hide an MCP tool that OMP added independently", async (t) => {
  const h = await host(t, {
    config: { customPresets: "core_native=freehand-core+mcpMode:native", agents: "main=core_native" },
    nativeTools: ["bash", "read", "edit"],
    toolSources: { mcp_late: "mcp" },
  });
  assert(!h.selection.includes("edit"));
  await h.run("dynamic allow edit");
  assert.equal(j(await h.execute({ action: "tools", id: "edit" })).changed, true);
  await lateRegister(h, "mcp_late");
  await h.run("dynamic off");
  assert(!h.selection.includes("edit"));
  await h.run("tools hybrid");
  assert(h.selection.includes("mcp_late"));
});
