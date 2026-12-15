export type McpMode = "native" | "lazy" | "strict";

export type McpToolRow = {
  name: string;
  description?: string;
  mcpServerName?: unknown;
  sourceInfo?: { source?: unknown; server?: unknown; serverName?: unknown; id?: unknown };
};

export type McpServerGroup = {
  server: string;
  tools: string[];
  descriptions: Record<string, string>;
  activeCount: number;
  deferredCount: number;
};

export type McpCatalogSnapshot = {
  servers: Map<string, McpServerGroup>;
  allMcpTools: Set<string>;
  toolToServer: Map<string, string>;
  deferred: McpServerGroup[];
  enabled: McpServerGroup[];
};

function nonEmptyTrimmed(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function isMcpToolRow(row: unknown): row is McpToolRow {
  if (typeof row !== "object" || row === null) return false;
  const candidate = row as { name?: unknown; sourceInfo?: { source?: unknown } };
  return typeof candidate.name === "string" && candidate.name.length > 0 && candidate.sourceInfo?.source === "mcp";
}

export function extractMcpServer(row: McpToolRow): string {
  const fromRow = nonEmptyTrimmed(row.mcpServerName);
  if (fromRow !== undefined) return fromRow;

  const fromSourceInfo =
    nonEmptyTrimmed(row.sourceInfo?.server) ??
    nonEmptyTrimmed(row.sourceInfo?.serverName) ??
    nonEmptyTrimmed(row.sourceInfo?.id);
  if (fromSourceInfo !== undefined) return fromSourceInfo;

  const doubleUnderscore = /^mcp__([^_]+(?:_[^_]+)*)__/i.exec(row.name);
  if (doubleUnderscore) return doubleUnderscore[1];

  const ompSingleSeparator = /^mcp__([a-z0-9-]+)_/i.exec(row.name);
  if (ompSingleSeparator) return ompSingleSeparator[1];

  const singleUnderscore = /^mcp_([a-z0-9-]+)_/i.exec(row.name);
  if (singleUnderscore) return singleUnderscore[1];

  return "mcp";
}

export function groupMcpTools(
  allTools: readonly unknown[] | undefined,
  baseline: readonly string[],
  activeTools: readonly string[],
): McpCatalogSnapshot {
  const baselineSet = new Set(baseline);
  const activeSet = new Set(activeTools);
  const servers = new Map<string, McpServerGroup>();
  const allMcpTools = new Set<string>();
  const toolToServer = new Map<string, string>();

  for (const row of allTools ?? []) {
    if (!isMcpToolRow(row)) continue;
    if (!baselineSet.has(row.name)) continue;
    if (allMcpTools.has(row.name)) continue;

    const server = extractMcpServer(row);
    let group = servers.get(server);
    if (!group) {
      group = { server, tools: [], descriptions: {}, activeCount: 0, deferredCount: 0 };
      servers.set(server, group);
    }

    group.tools.push(row.name);
    if (typeof row.description === "string" && row.description.length > 0) {
      group.descriptions[row.name] = row.description.slice(0, 160);
    }
    if (activeSet.has(row.name)) group.activeCount += 1;
    else group.deferredCount += 1;

    allMcpTools.add(row.name);
    toolToServer.set(row.name, server);
  }

  const byServer = (a: McpServerGroup, b: McpServerGroup): number => a.server.localeCompare(b.server);
  const deferred = [...servers.values()].filter((g) => g.deferredCount > 0).sort(byServer);
  const enabled = [...servers.values()].filter((g) => g.deferredCount === 0 && g.activeCount > 0).sort(byServer);

  return { servers, allMcpTools, toolToServer, deferred, enabled };
}

export function formatDeferredMcpHint(
  deferred: readonly McpServerGroup[],
  toolName: string,
  invocationStyle: "tool" | "command" = "tool",
): string {
  if (!deferred.length) return "";
  const parts = deferred
    .slice(0, 20)
    .map((g) => `${g.server} (${g.deferredCount} ${g.deferredCount === 1 ? "tool" : "tools"})`);
  if (deferred.length > 20) parts.push(`+${deferred.length - 20} more`);
  const how =
    invocationStyle === "command" ? `${toolName} mcp --id <server>` : `${toolName} action=mcp ids=["<server>"]`;
  return `Deferred MCP servers (enable when needed via ${how}): ${parts.join(", ")}.`;
}

export function searchMcpServers(groups: readonly McpServerGroup[], queryRaw: unknown): McpServerGroup[] {
  const tokens =
    typeof queryRaw === "string"
      ? queryRaw
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter(Boolean)
      : [];
  if (!tokens.length) return groups.slice();

  const scored: { group: McpServerGroup; score: number }[] = [];
  for (const group of groups) {
    let score = 0;
    const serverLower = group.server.toLowerCase();
    const toolsLower = group.tools.map((tool) => tool.toLowerCase());
    const descriptionsLower = Object.values(group.descriptions).map((d) => d.toLowerCase());
    for (const token of tokens) {
      if (serverLower.includes(token)) score += 5;
      if (toolsLower.some((tool) => tool.includes(token))) score += 3;
      if (descriptionsLower.some((desc) => desc.includes(token))) score += 1;
    }
    if (score > 0) scored.push({ group, score });
  }

  scored.sort((a, b) => b.score - a.score || a.group.server.localeCompare(b.group.server));
  return scored.map((entry) => entry.group);
}
