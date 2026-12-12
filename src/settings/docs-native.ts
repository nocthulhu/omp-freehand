// Native OMP feature toggle docs (TTSR, tracing, output, pruning, discovery).
import { inherit } from "./docs-shared.ts";
export const nativeDocs = {
  ttsr: {
    label: "TTSR",
    help: "Time-Traveling Stream Rules: OMP watches the model's output and interrupts it with a rule reminder when it matches a rule.",
    choices: {
      inherit: inherit("Native"),
      native: { name: "Native", description: "As OMP is configured", detail: "Leaves stream rules as OMP has them." },
      off: {
        name: "Off",
        description: "No stream-rule interruptions",
        detail: "Sets ttsr.enabled=false for the session.",
      },
    },
  },
  intentTracing: {
    label: "Intent tracing",
    help: "OMP asks the model for a short intent label with every tool call.",
    choices: {
      inherit: inherit("Native"),
      native: { name: "Native", description: "As OMP is configured", detail: "Leaves intent tracing as OMP has it." },
      off: {
        name: "Off",
        description: "No intent labels",
        detail: "Sets tools.intentTracing=false for the session; tool calls no longer carry the label.",
      },
    },
  },
  bashOutput: {
    label: "Bash output",
    help: "How shell command output reaches the model: through OMP's output minimizer and line-width cap, or exactly as printed.",
    choices: {
      inherit: inherit("Native"),
      native: {
        name: "Native",
        description: "OMP's minimizer and line cap",
        detail:
          "OMP's shell minimizer may rewrite noisy commands to condense their output, and long lines are cut at OMP's column limit.",
      },
      raw: {
        name: "Raw",
        description: "Output as printed",
        detail:
          "Sets shellMinimizer.enabled=false and tools.outputMaxColumns=0 for the session: commands run as written and lines are not cut. OMP's overall output size limits still apply.",
      },
    },
  },
  autoPrune: {
    label: "Auto-prune",
    help: "OMP's automatic removal of stale tool output, done at cache-safe points.",
    choices: {
      inherit: inherit("Native"),
      native: {
        name: "Native",
        description: "OMP prunes stale output",
        detail: "OMP drops older reads of a file once it is read again and drops useless tool results.",
      },
      off: {
        name: "Off",
        description: "Only the model prunes",
        detail:
          "Sets compaction.supersedeReads=false and compaction.dropUseless=false for the session; context shrinks only through the model's own edits or compaction.",
      },
    },
  },
  discovery: {
    label: "Tool discovery",
    help: "How freehand_context is offered to the model. Takes effect after restarting OMP.",
    choices: {
      inherit: inherit("Essential"),
      essential: {
        name: "Essential",
        description: "Always listed",
        detail: "freehand_context is always in the model's tool list.",
      },
      discoverable: {
        name: "Discoverable",
        description: "Found on demand",
        detail:
          "freehand_context is hidden until the model looks it up through OMP's tool discovery, which saves prompt space.",
      },
    },
  },
} as const;
