import assert from "node:assert/strict";
import test from "node:test";
import { host } from "./helpers/freehand-host.mjs";

const nativeTools = [
  "read",
  "bash",
  "edit",
  "grep",
  "write",
  "task",
  "mcp__github_search",
  "chrome_devtools",
  "web_search",
];
const toolSources = { mcp__github_search: "mcp", chrome_devtools: "extension", web_search: "builtin" };

for (const [label, config, dropped] of [
  ["freehand-core", { models: "*=freehand-core" }, ["edit", "web_search"]],
  ["freehand", { models: "*=freehand" }, ["read", "edit", "grep", "write", "web_search"]],
]) {
  test(`${label} keeps MCP and extension tools and trims only OMP built-ins`, async (t) => {
    const h = await host(t, { config, nativeTools, toolSources });
    await h.prep();
    assert(h.selection.includes("mcp__github_search"), "MCP tool kept");
    assert(h.selection.includes("chrome_devtools"), "extension tool kept");
    for (const name of dropped) assert(!h.selection.includes(name), `${name} trimmed`);
  });
}

test("a tool without provenance is trimmed like a built-in", async (t) => {
  const h = await host(t, { config: { models: "*=freehand-core" }, nativeTools: [...nativeTools, "mystery"] });
  await h.prep();
  assert(!h.selection.includes("mystery"));
  assert(!h.selection.includes("mcp__github_search"), "no provenance reported by this host");
});

test("an MCP tool OMP did not select stays off", async (t) => {
  const h = await host(t, {
    config: { models: "*=freehand-core" },
    nativeTools: ["read", "bash", "task"],
    toolSources: { mcp__later: "mcp" },
  });
  await h.prep();
  assert(!h.selection.includes("mcp__later"));
});
