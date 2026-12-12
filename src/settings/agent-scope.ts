// Which agents a session runs in, and their per-agent presets.
import { hasOwn } from "./schema.ts";
import { knownPreset, presetNames } from "./presets.ts";
import type { CustomPresetMap } from "./custom-presets.ts";
export type AgentScope = { main: boolean; all: boolean; names: string[]; presets: Record<string, string> };
export function defineOwnPreset(presets: Record<string, string>, name: string, value: string): void {
  Object.defineProperty(presets, name, { value, enumerable: true, writable: true, configurable: true });
}
export function parseAgentScope(text: unknown, custom?: CustomPresetMap): AgentScope | { error: string } {
  if (typeof text !== "string") return { error: "Use a comma-separated list of main, all, or subagent names." };
  const tokens = text
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.length) return { error: "Use at least one of main, all, or a subagent name." };
  const names: string[] = [],
    presets: Record<string, string> = {};
  for (const token of tokens) {
    const [rawName, rawPreset, ...rest] = token.split("=").map((part) => part.trim());
    if (rest.length || !/^[a-z0-9_-]+$/.test(rawName))
      return {
        error: `Invalid agent token "${token}"; use lowercase letters, digits, _ or -, optionally followed by =preset.`,
      };
    if (rawPreset !== undefined) {
      if (!knownPreset(rawPreset, custom))
        return { error: `Unknown preset "${rawPreset}" for ${rawName}; use one of ${presetNames(custom).join(", ")}.` };
      if (hasOwn(presets, rawName) && presets[rawName] !== rawPreset) return { error: `${rawName} has two presets.` };
      defineOwnPreset(presets, rawName, rawPreset);
    }
    if (!names.includes(rawName)) names.push(rawName);
  }
  return {
    main: names.includes("main"),
    all: names.includes("all"),
    names: names.filter((name) => name !== "main" && name !== "all"),
    presets,
  };
}
export function formatAgentScope(scope: AgentScope): string {
  const names = [...(scope.main ? ["main"] : []), ...(scope.all ? ["all"] : []), ...scope.names];
  return (
    names.map((name) => (hasOwn(scope.presets, name) ? `${name}=${scope.presets[name]}` : name)).join(",") || "main"
  );
}
export function agentInScope(scope: AgentScope, agent: { kind?: string; name?: string } | null | undefined): boolean {
  if (!scope || typeof scope !== "object" || "error" in scope) return false;
  if (!agent) return false;
  if (agent.kind === "main") return scope.main;
  if (agent.kind !== "sub") return false;
  const name = typeof agent.name === "string" ? agent.name.trim().toLowerCase() : "";
  if (!name) return false;
  return scope.names.includes(name) || (scope.all && name !== "advisor");
}
