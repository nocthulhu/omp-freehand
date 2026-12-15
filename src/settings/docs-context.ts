// Context access, transcript, edit timing, and context editing docs.
import { inherit } from "./docs-shared.ts";
export const contextDocs = {
  contextAccess: {
    label: "Context access",
    help: "How the model can edit its own context. Edits never delete history: they are saved as reversible overlays applied to what the model is sent.",
    choices: {
      inherit: inherit("Tool"),
      tool: {
        name: "Tool",
        description: "freehand_context tool",
        detail: "The model trims context with the freehand_context tool (inspect, drop, shorten, recall, restore).",
      },
      file: {
        name: "Transcript file",
        description: "Editable transcript file only",
        detail:
          "No freehand_context tool. Each turn the conversation is written to local://freehand-transcript.json; the model edits it with its normal file tools and Freehand applies the edits before the next request (FreeHand paper).",
      },
      both: {
        name: "Tool + file",
        description: "Tool and transcript file",
        detail: "Both the freehand_context tool and the transcript file.",
      },
    },
  },
  transcriptScope: {
    label: "Transcript scope",
    help: "What the model may change in the transcript file. Real messages are never reordered, and ids and roles cannot change.",
    choices: {
      inherit: inherit("Safe"),
      safe: {
        name: "Safe",
        description: "Tool results and notes",
        detail:
          "Shorten or drop tool results, omit whole tool-call groups, and add, edit or delete notes. Your messages and the model's text are read-only.",
      },
      full: {
        name: "Full",
        description: "Also user and assistant text",
        detail: "Everything in Safe, plus shortening user and assistant text and moving notes.",
      },
    },
  },
  editTiming: {
    label: "Edit timing",
    help: "When the model's context edits reach the model, whether made with freehand_context or in the transcript file. An edit changes history from that point on, so the provider's prompt cache is rebuilt from there.",
    choices: {
      inherit: inherit("Immediate"),
      immediate: {
        name: "Immediate",
        description: "Apply at the next request",
        detail: "Every edit applies at the next request, as in FreeHand.",
      },
      "cache-aware": {
        name: "Cache-aware",
        description: "Hold edits that cost more than they save",
        detail:
          "While the cache is warm (5 minutes by default, or 1 hour when OMP cache keepalive, long retention, or idle warming is active), an edit is held unless it touches only the last ~8k tokens or its removed tokens repay the cache rebuild within the expected remaining requests (10–100, counted since the last compaction). Also defers warm prefix mutations when OMP provider.appendOnlyContext is active unless under pressure or cold. Held edits apply once the cache goes cold or they pay off.",
      },
      "cold-only": {
        name: "Cold only",
        description: "Never mutate a warm prefix cache",
        detail:
          "Holds all context edits while the prompt cache is warm unless context reaches the pressure threshold; applies them once the cache goes cold or after a model switch. Opt-in maximum prefix-cache purity on any provider.",
      },
    },
  },
  contextEditing: {
    label: "Context edits",
    help: "Whether saved context edits (drops, shortenings, transcript edits) are applied to what the model is sent.",
    choices: {
      inherit: inherit("Enabled"),
      enabled: { name: "Enabled", description: "Apply saved edits", detail: "Saved edits are applied." },
      paused: {
        name: "Paused",
        description: "Send original history",
        detail:
          "The model sees the original history; edits stay saved and apply again when re-enabled (/freehand edits resume).",
      },
    },
  },
  mediaEdits: {
    label: "Media tool edits",
    help: "Whether image or snapcompacted visual tool results may be dropped to a reversible marker via freehand_context drop. Original images always remain in branch history for restore; inspect always surfaces non-text sizes either way.",
    choices: {
      inherit: inherit("Drop"),
      drop: {
        name: "Drop",
        description: "Allow dropping image/snapcompact tool results",
        detail:
          "Image and snapcompacted tool results are eligible for freehand_context drop (replacing them with a reversible marker while keeping raw images in branch history for restore).",
      },
      off: {
        name: "Off",
        description: "Text-only tool edits",
        detail:
          "Only text-only tool results may be dropped; image and snapcompacted visual tool results remain read-only (still shown in inspect with nonTextBlocks and mediaBytes).",
      },
    },
  },
} as const;
