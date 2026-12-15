// Prompt style, tool profile, memory, and skill docs.
import { inherit } from "./docs-shared.ts";
export const promptDocs = {
  promptMode: {
    label: "Prompt style",
    help: "How Freehand changes OMP's system prompt. Every style except Descriptive edits only exactly recognized stock text and leaves the prompt unchanged if OMP's wording differs. An explicit --system-prompt-template always wins.",
    choices: {
      inherit: inherit("Normal"),
      normal: { name: "Normal", description: "Stock OMP prompt", detail: "OMP's system prompt, unchanged." },
      minimal: {
        name: "Minimal",
        description: "One tactics paragraph replaced",
        detail:
          "Replaces OMP's General tactics paragraph (batching, direct entry, single-pass edits) with one neutral sentence; everything else stays stock.",
      },
      freehand: {
        name: "Freehand",
        description: "Neutral workflow rules",
        detail:
          "Minimal, plus recognized stock workflow rules (exploration, delegation, verification, delivery) replaced with short neutral versions. Unknown lines, tool docs and project rules are kept.",
      },
      raw: {
        name: "Raw",
        description: "Fewest stock rules (experimental)",
        detail: "Freehand, plus more stock policy lines shortened. Experimental.",
      },
      descriptive: {
        name: "Descriptive",
        description: "Short runtime description replaces the prompt",
        detail:
          "Replaces OMP's whole harness prompt with a ~200-word description of the runtime (tools, transcript file, meter), with no workflow rules or reminders. Project context and skills follow unless switched off. Applied as a session-only prompt template for the current model.",
      },
    },
  },
  promptProjectContext: {
    label: "Project context",
    help: "Whether recognized project and user context stays in the system prompt, across prompt styles. This does not control the harness style or skill list.",
    choices: {
      true: {
        name: "Keep",
        description: "Keep project and user context",
        detail:
          "Your project and user context stay in the prompt, as in the stock prompt (after the runtime description in Descriptive style).",
      },
      false: {
        name: "Omit",
        description: "Leave project and user context out",
        detail:
          "Omits recognized AGENTS.md, project rules, workstation information, memory context and user instruction sections. Other parts of the prompt still follow their own settings.",
      },
    },
  },
  toolProfile: {
    label: "Tool access",
    help: "Which of the tools OMP enabled the model may use. Freehand only removes tools; it never adds one OMP did not enable. Only OMP's built-in tools are trimmed: MCP servers' and other plugins' tools stay available in every profile. Memory visibility is separate. Built-in profiles keep context_notes, new_context, read and grep when OMP has enabled all four and notes-backed context windows are on. Explicit extra-tool grants (/freehand dynamic) are separate.",
    choices: {
      inherit: inherit("Native"),
      native: {
        name: "Native",
        description: "All OMP tools plus freehand_context",
        detail:
          "Every tool OMP enabled, except memory tools if set to Lean. Includes freehand_context when Context access includes the tool.",
      },
      hybrid: {
        name: "Hybrid",
        description: "Core tools plus freehand_context",
        detail:
          "OMP's built-in tools trimmed to bash, read, grep, write, task, wait, yield, out, context_notes, new_context, checkpoint and rewind, plus freehand_context; MCP servers' and other plugins' tools stay available. Memory tools follow Memory tools.",
      },
      bash: {
        name: "Bash",
        description: "Bash for file and shell work",
        detail:
          "Keeps OMP's bash and OMP-native task, wait, yield, and the checkpoint/rewind pair when OMP enabled them; other OMP built-ins are trimmed, while MCP servers' and other plugins' tools stay available. Notes-backed context and memory tools follow their own settings. Includes freehand_context when Context access includes the tool.",
      },
      off: {
        name: "Off",
        description: "Global tool-off safety floor",
        detail:
          "Pauses Freehand's tool filtering, prompt changes and native overrides, leaving OMP's own behavior in place. As a global safety switch it wins over session presets, rules and exact model or role configs. Change this setting before a preset can take effect again.",
      },
    },
  },
  memoryMode: {
    label: "Memory tools",
    help: "Whether OMP's memory tools (recall, retain, reflect, memory_edit, learn, manage_skill) stay, in every Tool access setting. Stored memories and OMP's memory settings are unchanged.",
    choices: {
      inherit: inherit("Native"),
      native: {
        name: "Native",
        description: "Keep memory tools",
        detail: "Built-in tool profiles keep the memory tools OMP enabled.",
      },
      lean: {
        name: "Lean",
        description: "Drop memory tools",
        detail: "Removes the memory tools from the model's tool list, whatever Tool access is.",
      },
    },
  },
  mcpMode: {
    label: "MCP loading",
    help: "Whether top-level MCP server tools load upfront or stay deferred behind a compact server index until enabled via freehand_context action=mcp. Lazy yields to OMP's own MCP deferral when eval is active; Strict always defers. When Context access hides freehand_context, MCP tools stay native so none are stranded.",
    choices: {
      inherit: inherit("Native"),
      native: {
        name: "Native",
        description: "OMP's MCP tools upfront",
        detail: "Keeps every MCP server tool OMP selected active from the start of the session.",
      },
      lazy: {
        name: "Lazy",
        description: "Defer MCP schemas until needed",
        detail:
          "Defers top-level MCP tool schemas until enabled via freehand_context action=mcp, advertising deferred servers in one line. Yields to OMP mcp.evalNamespaces when eval is active, since OMP already keeps MCP tools off the top-level schema.",
      },
      strict: {
        name: "Strict",
        description: "Always defer MCP servers",
        detail:
          "Withholds MCP server tools from the active tool list until enabled via freehand_context action=mcp, even when OMP mcp.evalNamespaces is active.",
      },
    },
  },
  skillMode: {
    label: "Skill list",
    help: "How skills appear in the system prompt. Skills stay loadable through skill:// in every mode.",
    choices: {
      inherit: inherit("Native"),
      native: {
        name: "Native",
        description: "Leave OMP's skillful setting unchanged",
        detail: "Leaves OMP's own skillful setting untouched. Whatever OMP puts in the prompt stays as-is.",
      },
      compact: {
        name: "Compact",
        description: "Project-aware, grouped skill index",
        detail:
          "Overrides OMP's skillful=false when needed, lists project-relevant and ungrouped skills by bare name, folds foreign-project managed skills and large prefix families into one searchable summary line, and searches all verified skills through freehand_context action=skills. Falls back to the full list when freehand_context is unavailable.",
      },
      catalog: {
        name: "Catalog",
        description: "One bare-name line per skill",
        detail:
          "Overrides OMP's skillful=false when needed, replaces the prompt's skill descriptions with bare names verified against OMP's skill registry, and searches descriptions through freehand_context action=skills. Falls back to the full list when freehand_context is unavailable.",
      },
      full: {
        name: "Full",
        description: "Full list when search is off; compact when search is on",
        detail:
          "Overrides OMP's skillful=false so skills never disappear. When freehand_context action=skills is unavailable (file-only access), keeps OMP's full skill list in the prompt; when search is active, compacts the prompt list so full descriptions are not duplicated alongside search.",
      },
      off: {
        name: "Off",
        description: "No skill list in prompt",
        detail:
          "Sets OMP's skillful=false for the session so no skill list is placed in the prompt. When freehand_context is visible, action=skills still searches OMP's enabled skills.",
      },
    },
  },
} as const;
