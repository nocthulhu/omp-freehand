import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { host, j } from "./helpers/freehand-host.mjs";
import {
  extractMcpServer,
  formatDeferredMcpHint,
  groupMcpTools,
  isMcpToolRow,
  searchMcpServers,
} from "../src/mcp-lazy.ts";

// The host harness exposes registry rows as { name, sourceInfo: { source } }
// only (see tests/helpers/freehand-host.mjs getAllTools), so in host tests the
// MCP server is extracted from the mcp__<server>__<tool> name. Explicit
// sourceInfo.server/serverName/id fields and tool descriptions are exercised
// in the pure-helper tests below.

const BUILTINS = ["bash", "read", "edit", "grep", "write"];
const EXT_TOOL = "ext_lookup";
const GITHUB_TOOLS = ["mcp__github__list_issues", "mcp__github__create_pr"];
const POSTGRES_TOOLS = ["mcp__postgres__query", "mcp__postgres__schema"];
const SLACK_TOOLS = ["mcp__slack__post", "mcp__slack__list_channels"];
const MCP_TOOLS = [...GITHUB_TOOLS, ...POSTGRES_TOOLS];
const NATIVE_TOOLS = [...BUILTINS, EXT_TOOL, ...MCP_TOOLS];
const TOOL_SOURCES = {
  [EXT_TOOL]: "extension",
  ...Object.fromEntries(MCP_TOOLS.map((name) => [name, "mcp"])),
  // Predeclared so lateRegister() rows report source "mcp"; absent from the
  // initial registry/selection until the late-connect test registers them.
  ...Object.fromEntries(SLACK_TOOLS.map((name) => [name, "mcp"])),
  // Registered-only fixtures for the no-escalation test: source "mcp" so the
  // harness reports them in getAllTools(), but they are never host-selected.
  mcp__regonly__ping: "mcp",
  mcp__github__regonly_tool: "mcp",
};

const lazyHost = (t, suffix = "") =>
  host(t, {
    config: { customPresets: `probe=native+mcpMode:lazy${suffix}`, agents: "main=probe" },
    nativeTools: NATIVE_TOOLS,
    toolSources: TOOL_SOURCES,
  });

const mcpEvalNativeAdapter = () => ({
  ompSetting: async (_ctx, key) => (key === "mcpEvalNamespaces" ? true : null),
  sync: async () => ({ available: true, applied: [], cleared: [] }),
  clear: async () => [],
  isolate: async () => ({ restored: [], promptAffected: false }),
  resolveTranscript: async (ctx) => ({
    path: path.join(ctx.cwd ?? ".", "freehand-transcript.json"),
    location: "temp",
    address: "unused",
    root: null,
  }),
});

const evalMcpHost = (t, mode, { withEval = true } = {}) =>
  host(t, {
    config: { customPresets: `probe=native+mcpMode:${mode}`, agents: "main=probe" },
    nativeTools: [...(withEval ? ["eval"] : []), ...NATIVE_TOOLS],
    toolSources: TOOL_SOURCES,
    nativeAdapter: mcpEvalNativeAdapter,
  });

const promptText = async (h) => (await h.prep()).systemPrompt.join("\n");
const deferredServers = (status) => status.deferred.map((g) => g.server);
const enabledServers = (status) => status.enabled.map((g) => g.server);

// Mimic OMP late registration: the tool joins the live registry AND OMP's own
// active selection, without Freehand asking for it (same pattern as
// freehand-tool-menu.test.mjs).
async function lateRegister(h, name) {
  h.pi.registerTool({ name, description: `${name} fixture`, parameters: {} });
  assert.ok(
    h.pi.getAllTools().some((t) => t.name === name),
    `${name} must be in the registry fixture`,
  );
  if (!h.selection.includes(name)) await h.pi.setActiveTools([...h.selection, name]);
}

const mkGroup = (server, deferredCount, extra = {}) => ({
  server,
  tools: [],
  descriptions: {},
  activeCount: 0,
  deferredCount,
  ...extra,
});

// ---------------------------------------------------------------------------
// Pure helpers (src/mcp-lazy.ts)
// ---------------------------------------------------------------------------

test("isMcpToolRow accepts only rows with a name and sourceInfo.source=mcp", () => {
  assert.equal(isMcpToolRow({ name: "mcp__github__list", sourceInfo: { source: "mcp" } }), true);
  for (const row of [
    { name: "bash", sourceInfo: { source: "builtin" } },
    { name: "ext_tool", sourceInfo: { source: "extension" } },
    { name: "sdk_tool", sourceInfo: { source: "sdk" } },
    { name: "no_source" },
    { name: "null_source", sourceInfo: null },
    { name: "upper", sourceInfo: { source: "MCP" } },
    { sourceInfo: { source: "mcp" } },
    { name: "", sourceInfo: { source: "mcp" } },
    { name: 42, sourceInfo: { source: "mcp" } },
    null,
    undefined,
    "mcp__github__list",
  ])
    assert.equal(isMcpToolRow(row), false, JSON.stringify(row));
});

test("extractMcpServer prefers sourceInfo server > serverName > id, then the tool name", () => {
  const row = (name, sourceInfo) => ({ name, sourceInfo: { source: "mcp", ...sourceInfo } });
  assert.equal(extractMcpServer(row("mcp__x__y", { server: "srv-a", serverName: "srv-b", id: "srv-c" })), "srv-a");
  assert.equal(extractMcpServer(row("mcp__x__y", { server: "  srv-a  ", serverName: "srv-b" })), "srv-a");
  assert.equal(extractMcpServer(row("mcp__x__y", { server: " ", serverName: "srv-b", id: "srv-c" })), "srv-b");
  assert.equal(extractMcpServer(row("mcp__x__y", { server: 42, serverName: "srv-b" })), "srv-b");
  assert.equal(extractMcpServer(row("mcp__x__y", { id: "srv-c" })), "srv-c");
  // No usable sourceInfo fields: parse mcp__<server>__<tool>, including
  // server names that themselves contain single underscores.
  assert.equal(extractMcpServer(row("mcp__github__list_issues", {})), "github");
  assert.equal(extractMcpServer(row("mcp__chrome_devtools__click", {})), "chrome_devtools");
  assert.equal(extractMcpServer(row("mcp__postgres__query", { server: undefined })), "postgres");
  // Single-underscore form mcp_<server>_<tool>.
  assert.equal(extractMcpServer(row("mcp_github_list_issues", {})), "github");
  assert.equal(extractMcpServer(row("mcp_my-server_tool", {})), "my-server");
  // Nothing matches: generic fallback.
  assert.equal(extractMcpServer(row("plain_tool", {})), "mcp");
  assert.equal(extractMcpServer(row("mcp_tool", {})), "mcp");
  assert.equal(extractMcpServer({ name: "mcp" }), "mcp");
});

test("extractMcpServer prioritizes mcpServerName and parses OMP and Claude Code mcp__ names", () => {
  assert.equal(
    extractMcpServer({
      name: "mcp__chrome_devtools_mcp_click",
      mcpServerName: "chrome_devtools_mcp",
      sourceInfo: { source: "mcp" },
    }),
    "chrome_devtools_mcp",
  );
  assert.equal(extractMcpServer({ name: "mcp__verunex_get_status", sourceInfo: { source: "mcp" } }), "verunex");
  assert.equal(extractMcpServer({ name: "mcp__my_server__do_thing", sourceInfo: { source: "mcp" } }), "my_server");
});

test("groupMcpTools strictly excludes non-baseline tools and counts active vs deferred", () => {
  const long = "x".repeat(200);
  const rows = [
    { name: "bash", sourceInfo: { source: "builtin" } },
    { name: "ext_lookup", sourceInfo: { source: "extension" } },
    { name: "mcp__github__list_issues", description: "List issues", sourceInfo: { source: "mcp", server: "github" } },
    { name: "mcp__github__create_pr", description: long, sourceInfo: { source: "mcp" } },
    // Duplicate registration of the same tool: ignored after the first row.
    { name: "mcp__github__list_issues", description: "duplicate", sourceInfo: { source: "mcp", server: "github" } },
    { name: "mcp__postgres__query", description: "Run SQL", sourceInfo: { source: "mcp", serverName: "postgres" } },
    // Registered MCP tool outside the baseline: never enters the catalog.
    { name: "mcp__outside__secret", description: "not in baseline", sourceInfo: { source: "mcp", server: "outside" } },
  ];
  const baseline = ["bash", "mcp__github__list_issues", "mcp__github__create_pr", "mcp__postgres__query"];
  const snap = groupMcpTools(rows, baseline, ["bash", "mcp__github__list_issues"]);

  assert.deepEqual([...snap.servers.keys()].sort(), ["github", "postgres"]);
  assert.equal(snap.servers.get("outside"), undefined);
  assert.equal(snap.allMcpTools.size, 3);
  assert.equal(snap.allMcpTools.has("mcp__outside__secret"), false);
  assert.equal(snap.toolToServer.get("mcp__postgres__query"), "postgres");

  const github = snap.servers.get("github");
  assert.deepEqual(github.tools, ["mcp__github__list_issues", "mcp__github__create_pr"]);
  assert.equal(github.activeCount, 1);
  assert.equal(github.deferredCount, 1);
  assert.equal(github.descriptions.mcp__github__list_issues, "List issues");
  assert.equal(github.descriptions.mcp__github__create_pr, "x".repeat(160), "descriptions truncated to 160 chars");

  const postgres = snap.servers.get("postgres");
  assert.equal(postgres.activeCount, 0);
  assert.equal(postgres.deferredCount, 1);

  // Both partially/fully deferred servers are listed, sorted by server;
  // a partially active server is not "enabled".
  assert.deepEqual(
    snap.deferred.map((g) => g.server),
    ["github", "postgres"],
  );
  assert.deepEqual(snap.enabled, []);

  const allActive = groupMcpTools(rows, baseline, [...baseline, "mcp__postgres__query"]);
  assert.deepEqual(allActive.deferred, []);
  assert.deepEqual(
    allActive.enabled.map((g) => g.server),
    ["github", "postgres"],
  );

  const empty = groupMcpTools(undefined, baseline, []);
  assert.equal(empty.servers.size, 0);
  assert.equal(empty.allMcpTools.size, 0);
});

test("formatDeferredMcpHint is empty without deferred servers, singular/plural aware, capped at 20", () => {
  assert.equal(formatDeferredMcpHint([], "freehand_context"), "");
  assert.equal(
    formatDeferredMcpHint([mkGroup("github", 1)], "freehand_context"),
    'Deferred MCP servers (enable when needed via freehand_context action=mcp ids=["<server>"]): github (1 tool).',
  );
  assert.equal(
    formatDeferredMcpHint([mkGroup("github", 1)], "freehand_context", "command"),
    "Deferred MCP servers (enable when needed via freehand_context mcp --id <server>): github (1 tool).",
  );
  assert.match(
    formatDeferredMcpHint([mkGroup("github", 2), mkGroup("postgres", 1)], "freehand_context"),
    /github \(2 tools\), postgres \(1 tool\)\.$/,
  );

  const many = Array.from({ length: 23 }, (_, i) => mkGroup(`s${i}`, 1));
  const capped = formatDeferredMcpHint(many, "freehand_context");
  assert.match(capped, /s19 \(1 tool\), \+3 more\.$/);
  assert.doesNotMatch(capped, /s20 \(/);

  const exact = formatDeferredMcpHint(many.slice(0, 20), "freehand_context");
  assert.match(exact, /s19 \(1 tool\)\.$/);
  assert.doesNotMatch(exact, /more/);
});

test("searchMcpServers ranks server > tool > description and returns all for an empty query", () => {
  const byDescription = mkGroup("alpha", 1, {
    tools: ["mcp__alpha__thing"],
    descriptions: { mcp__alpha__thing: "a needle here" },
  });
  const byTool = mkGroup("beta", 1, { tools: ["mcp__beta__needle_tool"] });
  const byServer = mkGroup("needle", 1, { tools: ["mcp__needle__thing"] });
  const noMatch = mkGroup("gamma", 1, { tools: ["mcp__gamma__thing"], descriptions: { mcp__gamma__thing: "nothing" } });
  const groups = [byDescription, byTool, byServer, noMatch];

  assert.deepEqual(
    searchMcpServers(groups, "needle").map((g) => g.server),
    ["needle", "beta", "alpha"],
  );
  // Punctuation/case in the query tokenizes the same way.
  assert.deepEqual(
    searchMcpServers(groups, "Needle!").map((g) => g.server),
    ["needle", "beta", "alpha"],
  );
  // Equal scores break ties alphabetically by server.
  const tie = [
    mkGroup("delta", 1, { tools: ["mcp__delta__needle"] }),
    mkGroup("beta2", 1, { tools: ["mcp__beta2__needle"] }),
  ];
  assert.deepEqual(
    searchMcpServers(tie, "needle").map((g) => g.server),
    ["beta2", "delta"],
  );

  assert.deepEqual(searchMcpServers(groups, ""), groups);
  assert.deepEqual(searchMcpServers(groups, undefined), groups);
  assert.deepEqual(searchMcpServers(groups, 42), groups);
  assert.deepEqual(searchMcpServers(groups, "absent"), []);
});

// ---------------------------------------------------------------------------
// Host integration
// ---------------------------------------------------------------------------

test("lazy context profile defers MCP tools but keeps built-ins and the extension tool", async (t) => {
  const h = await lazyHost(t);
  for (const name of MCP_TOOLS) assert(!h.selection.includes(name), `${name} deferred`);
  for (const name of BUILTINS) assert(h.selection.includes(name), `${name} stays active`);
  assert(h.selection.includes(EXT_TOOL), "non-MCP extension tool stays active");
  assert(h.selection.includes("freehand_context"), "context tool stays available to enable servers");
});

test("lazy mode defers MCP tools under hybrid and bash profiles while external tools stay", async (t) => {
  const h = await lazyHost(t);

  await h.run("tools hybrid");
  for (const name of MCP_TOOLS) assert(!h.selection.includes(name), `${name} deferred under hybrid`);
  assert(h.selection.includes(EXT_TOOL), "extension tool stays under hybrid");
  for (const name of ["bash", "read", "grep", "write"]) assert(h.selection.includes(name), `${name} kept by hybrid`);
  assert(!h.selection.includes("edit"), "edit is trimmed by hybrid itself, not by lazy MCP");

  await h.run("tools bash");
  for (const name of MCP_TOOLS) assert(!h.selection.includes(name), `${name} deferred under bash`);
  assert(h.selection.includes(EXT_TOOL), "extension tool stays under bash");
  assert(h.selection.includes("bash"), "bash stays under bash profile");
  for (const name of ["read", "edit", "grep", "write"])
    assert(!h.selection.includes(name), `${name} trimmed by bash profile`);

  await h.run("tools native");
  for (const name of MCP_TOOLS) assert(!h.selection.includes(name), `${name} deferred again under context`);
  assert(h.selection.includes(EXT_TOOL), "extension tool stays under context");
  for (const name of BUILTINS) assert(h.selection.includes(name), `${name} restored under context`);
});

test("before_agent_start injects the deferred MCP hint even with cues off", async (t) => {
  const h = await lazyHost(t, "+cues:off");
  const text = await promptText(h);
  assert.match(
    text,
    /Deferred MCP servers \(enable when needed via freehand_context action=mcp ids=\["<server>"\]\): github \(2 tools\), postgres \(2 tools\)\./,
  );
  assert.doesNotMatch(text, /Context hygiene is the model's job/, "cues off still applies");
});

test("freehand_context action=mcp lists deferred servers and filters by query", async (t) => {
  const h = await lazyHost(t);
  const status = j(await h.execute({ action: "mcp" }));
  assert.equal(status.mode, "lazy");
  assert.equal(status.active, true);
  assert.deepEqual(deferredServers(status), ["github", "postgres"]);
  assert.deepEqual(status.enabled, []);
  assert.equal(status.totalServers, 2);
  assert.equal(status.totalTools, 4);
  assert.deepEqual(status.deferred[0].tools, GITHUB_TOOLS);
  assert.equal(status.deferred[0].activeCount, 0);
  assert.equal(status.deferred[0].deferredCount, 2);

  const filtered = j(await h.execute({ action: "mcp", query: "issues" }));
  assert.equal(filtered.query, "issues");
  assert.deepEqual(deferredServers(filtered), ["github"]);
  assert.equal(filtered.totalServers, 2, "totals still describe the whole catalog");
});

test("enabling servers by id then ids activates only those tools and updates the hint", async (t) => {
  const h = await lazyHost(t);

  const first = j(await h.execute({ action: "mcp", id: "github" }));
  assert.equal(first.changed, true);
  assert.deepEqual(first.enabledServers, ["github"]);
  assert.deepEqual(first.addedTools, GITHUB_TOOLS);
  for (const name of GITHUB_TOOLS) assert(h.selection.includes(name), `${name} activated`);
  for (const name of POSTGRES_TOOLS) assert(!h.selection.includes(name), `${name} stays deferred`);
  assert.deepEqual(deferredServers(first), ["postgres"]);
  assert.deepEqual(enabledServers(first), ["github"]);

  const afterGithub = await promptText(h);
  assert.match(afterGithub, /Deferred MCP servers .*postgres \(2 tools\)\./);
  assert.doesNotMatch(afterGithub, /github \(2 tools\)/, "enabled server leaves the hint");

  const again = j(await h.execute({ action: "mcp", id: "github" }));
  assert.equal(again.changed, false);
  assert.equal(again.reason, "Already enabled");

  const second = j(await h.execute({ action: "mcp", ids: ["postgres"] }));
  assert.equal(second.changed, true);
  assert.deepEqual(second.enabledServers, ["postgres"]);
  assert.deepEqual(second.addedTools, POSTGRES_TOOLS);
  for (const name of MCP_TOOLS) assert(h.selection.includes(name), `${name} active`);

  const afterAll = await promptText(h);
  assert.doesNotMatch(afterAll, /Deferred MCP servers/, "no deferred servers, no hint");
});

test("unknown servers and id+ids together are rejected without changing the selection", async (t) => {
  const h = await lazyHost(t);
  const before = h.selection.slice();

  const unknown = j(await h.execute({ action: "mcp", id: "nonexistent" }));
  assert.equal(unknown.changed, false);
  assert.deepEqual(unknown.rejected, ["nonexistent"]);
  assert.deepEqual(h.selection, before);

  const both = await h.execute({ action: "mcp", id: "github", ids: ["postgres"] });
  assert.match(both, /Use id or ids, not both/);
  assert.deepEqual(h.selection, before);
});

test("registered-only MCP tools outside the initial baseline are never escalated", async (t) => {
  const h = await lazyHost(t);
  // In getAllTools() (registered) but never in OMP's initial active selection,
  // so Freehand's baseline (s.original) must not include them.
  h.pi.registerTool({ name: "mcp__regonly__ping", description: "registered only", parameters: {} });
  h.pi.registerTool({ name: "mcp__github__regonly_tool", description: "registered only", parameters: {} });
  assert.ok(h.pi.getAllTools().some((x) => x.name === "mcp__regonly__ping"));
  assert.ok(h.pi.getAllTools().some((x) => x.name === "mcp__github__regonly_tool"));

  const status = j(await h.execute({ action: "mcp" }));
  assert.equal(status.totalServers, 2, "registered-only servers stay out of the catalog");
  assert.equal(status.totalTools, 4);

  const rejected = j(await h.execute({ action: "mcp", id: "regonly" }));
  assert.equal(rejected.changed, false);
  assert.deepEqual(rejected.rejected, ["regonly"]);
  assert(!h.selection.includes("mcp__regonly__ping"));

  // Even enabling a baseline server must not pull in its registered-only tool.
  const enabled = j(await h.execute({ action: "mcp", id: "github" }));
  assert.equal(enabled.changed, true);
  assert.deepEqual(enabled.addedTools, GITHUB_TOOLS);
  assert(!h.selection.includes("mcp__github__regonly_tool"), "no escalation beyond the baseline");
});

test("lazy MCP fails open when contextAccess is file (tool not visible)", async (t) => {
  const h = await lazyHost(t, "+contextAccess:file");
  for (const name of MCP_TOOLS) assert(h.selection.includes(name), `${name} stays active so nothing is stranded`);
  assert(h.selection.includes(EXT_TOOL), "extension tool stays active");
  for (const name of BUILTINS) assert(h.selection.includes(name), `${name} stays active`);
});

test("/freehand status and mcp native/lazy/off transitions restore and re-defer MCP tools", async (t) => {
  const h = await lazyHost(t);
  assert.match(await h.run("status"), /mcp=lazy/);

  await h.run("mcp native");
  for (const name of MCP_TOOLS) assert(h.selection.includes(name), `${name} restored by mcp native`);
  assert.match(await h.run("status"), /mcp=native/);

  await h.run("mcp lazy");
  for (const name of MCP_TOOLS) assert(!h.selection.includes(name), `${name} re-deferred by mcp lazy`);
  assert.match(await h.run("status"), /mcp=lazy/);

  await h.run("off");
  for (const name of MCP_TOOLS) assert(h.selection.includes(name), `${name} restored by off`);
  for (const name of BUILTINS) assert(h.selection.includes(name), `${name} restored by off`);
  assert(h.selection.includes(EXT_TOOL), "extension tool restored by off");
  assert(!h.selection.includes("freehand_context"), "off removes the context tool");
});

test("a late-connecting MCP server is captured into the baseline and deferred; disconnect leaves mcpStatus", async (t) => {
  const h = await lazyHost(t);
  assert.equal(j(await h.execute({ action: "mcp" })).totalServers, 2);

  // Slack connects after session start: registry + OMP active selection gain
  // its tools, then a reapply syncs them into the baseline and lazy defers them.
  for (const name of SLACK_TOOLS) await lateRegister(h, name);
  for (const name of SLACK_TOOLS) assert(h.selection.includes(name), `${name} host-selected on connect`);

  await h.run("tools native");
  for (const name of SLACK_TOOLS) assert(!h.selection.includes(name), `${name} deferred after reapply`);

  let status = j(await h.execute({ action: "mcp" }));
  assert.deepEqual(deferredServers(status), ["github", "postgres", "slack"]);
  assert.equal(status.totalServers, 3);
  assert.equal(status.totalTools, 6);
  assert.deepEqual(status.deferred.find((g) => g.server === "slack").tools, SLACK_TOOLS);

  const enabled = j(await h.execute({ action: "mcp", id: "slack" }));
  assert.equal(enabled.changed, true);
  for (const name of SLACK_TOOLS) assert(h.selection.includes(name), `${name} enabled`);

  // Disconnect: registry and OMP active selection both lose the tools.
  for (const name of SLACK_TOOLS) delete h.tools[name];
  assert.ok(!h.pi.getAllTools().some((x) => x.name.startsWith("mcp__slack__")));
  await h.pi.setActiveTools(h.selection.filter((x) => !x.startsWith("mcp__slack__")));
  await h.run("tools native");

  status = j(await h.execute({ action: "mcp" }));
  assert.deepEqual(deferredServers(status), ["github", "postgres"]);
  assert.equal(status.totalServers, 2);
  assert.equal(status.totalTools, 4);
  assert.doesNotMatch(JSON.stringify(status), /slack/, "disconnected server leaves mcpStatus cleanly");
  for (const name of SLACK_TOOLS) assert(!h.selection.includes(name));
});

test("action=mcp empty strict-schema defaults return status and single selections enable cleanly", async (t) => {
  const h = await lazyHost(t);
  const status = j(await h.execute({ action: "mcp", id: "", ids: [], query: "", offset: 0, summary: "", level: "" }));
  assert.equal(status.mode, "lazy");
  assert.equal(status.active, true);
  assert.deepEqual(deferredServers(status), ["github", "postgres"]);

  const byId = j(await h.execute({ action: "mcp", id: "github", ids: [] }));
  assert.equal(byId.changed, true);
  assert.deepEqual(byId.addedTools, GITHUB_TOOLS);
  for (const name of GITHUB_TOOLS) assert(h.selection.includes(name), `${name} enabled by id`);
  for (const name of POSTGRES_TOOLS) assert(!h.selection.includes(name), `${name} stays deferred`);

  const byIds = j(await h.execute({ action: "mcp", id: "", ids: ["postgres"] }));
  assert.equal(byIds.changed, true);
  assert.deepEqual(byIds.addedTools, POSTGRES_TOOLS);
  for (const name of MCP_TOOLS) assert(h.selection.includes(name), `${name} enabled`);
});

test("mcpStatus.note advertises action=mcp ids selector", async (t) => {
  const h = await lazyHost(t);
  const status = j(await h.execute({ action: "mcp" }));
  assert.match(status.note, /action=mcp, ids=\["<server>"\]/);
  assert.doesNotMatch(status.note, /operation=enable/);
});

test("lazy mcpMode yields to OMP mcp.evalNamespaces when eval is active", async (t) => {
  const h = await evalMcpHost(t, "lazy");
  for (const name of MCP_TOOLS) assert(h.selection.includes(name), `${name} stays active under eval namespaces`);
  assert(h.selection.includes("eval"), "eval stays active");

  const status = j(await h.execute({ action: "mcp" }));
  assert.equal(status.mode, "lazy");
  assert.equal(status.active, false);
  assert.match(status.note, /mcp\.evalNamespaces/);
  assert.match(status.note, /mcpMode=strict/);

  const prompt = (await h.prep(["base"])).systemPrompt.join("\n");
  assert.doesNotMatch(prompt, /Deferred MCP servers/);
});

test("strict mcpMode withholds MCP tools even with mcp.evalNamespaces and eval active", async (t) => {
  const h = await evalMcpHost(t, "strict");
  for (const name of MCP_TOOLS) assert(!h.selection.includes(name), `${name} withheld under strict`);
  assert(h.selection.includes("eval"), "eval stays active");

  const status = j(await h.execute({ action: "mcp" }));
  assert.equal(status.mode, "strict");
  assert.equal(status.active, true);
  assert.deepEqual(deferredServers(status), ["github", "postgres"]);

  const prompt = (await h.prep(["base"])).systemPrompt.join("\n");
  assert.match(
    prompt,
    /Deferred MCP servers \(enable when needed via freehand_context action=mcp ids=\["<server>"\]\): github \(2 tools\), postgres \(2 tools\)\./,
  );

  const enabled = j(await h.execute({ action: "mcp", ids: ["github"] }));
  assert.equal(enabled.changed, true);
  assert.deepEqual(enabled.addedTools, GITHUB_TOOLS);
  for (const name of GITHUB_TOOLS) assert(h.selection.includes(name), `${name} enabled`);
  for (const name of POSTGRES_TOOLS) assert(!h.selection.includes(name), `${name} stays deferred`);
});

test("/freehand mcp strict withholds MCP tools after lazy yielded to mcp.evalNamespaces", async (t) => {
  const h = await evalMcpHost(t, "lazy");
  for (const name of MCP_TOOLS) assert(h.selection.includes(name), `${name} active before switch`);

  const strict = j(await h.run("mcp strict"));
  assert.equal(strict.mode, "strict");
  assert.equal(strict.active, true);
  for (const name of MCP_TOOLS) assert(!h.selection.includes(name), `${name} withheld after mcp strict`);

  const prompt = (await h.prep(["base"])).systemPrompt.join("\n");
  assert.match(
    prompt,
    /Deferred MCP servers \(enable when needed via freehand_context action=mcp ids=\["<server>"\]\):/,
  );

  const enabled = j(await h.execute({ action: "mcp", ids: ["github"] }));
  assert.equal(enabled.changed, true);
  assert.deepEqual(enabled.addedTools, GITHUB_TOOLS);
  for (const name of GITHUB_TOOLS) assert(h.selection.includes(name), `${name} enabled`);
});

test("lazy mcpMode still withholds MCP tools without eval even when mcp.evalNamespaces is true", async (t) => {
  const h = await evalMcpHost(t, "lazy", { withEval: false });
  assert(!h.selection.includes("eval"), "eval absent from native tools");
  for (const name of MCP_TOOLS) assert(!h.selection.includes(name), `${name} withheld without eval`);

  const status = j(await h.execute({ action: "mcp" }));
  assert.equal(status.mode, "lazy");
  assert.equal(status.active, true);

  const prompt = (await h.prep(["base"])).systemPrompt.join("\n");
  assert.match(
    prompt,
    /Deferred MCP servers \(enable when needed via freehand_context action=mcp ids=\["<server>"\]\):/,
  );
});
