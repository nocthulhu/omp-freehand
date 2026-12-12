// Telemetry, meter, and cues docs.
import { inherit } from "./docs-shared.ts";
export const telemetryDocs = {
  telemetry: {
    label: "Telemetry",
    help: "What resource information Freehand shows the model or you. Pulses report context size, recorded cost, cache share and reclaimable tool output; numbers OMP has not reported are shown as unknown, never zero. Adaptive telemetry pulses are separate from Adaptive context reminders, which prompt the model to consider trimming its context.",
    choices: {
      inherit: inherit("Manual"),
      manual: {
        name: "Manual",
        description: "Only on request",
        detail: "Adds nothing to the model's context; use /freehand pulse or freehand_context action=pulse.",
      },
      auto: {
        name: "Auto",
        description: "Pulse every few turns",
        detail: "Adds a short [FH pulse] line to the model's context every Pulse interval turns.",
      },
      adaptive: {
        name: "Adaptive",
        description: "Pulse only when it matters",
        detail:
          "Adds a pulse only when context passes Pressure threshold, removing stale tool output would pay for its cache rebuild, or the cache went cold after a model switch.",
      },
      ui: {
        name: "UI only",
        description: "Widget for you, nothing for the model",
        detail: "Shows the pulse in a local widget; the model sees nothing.",
      },
      meter: {
        name: "Meter",
        description: "Neutral meter line, no advice",
        detail:
          "Attaches a neutral meter line (no advice) to tool results every Pulse interval turns, as in the FreeHand paper; a final reply's line arrives with your next prompt. Format: Meter style.",
      },
    },
  },
  telemetryInterval: {
    label: "Pulse interval",
    help: "Completed turns between Auto pulses, UI updates or Meter lines, 1–128. Manual and Adaptive are not interval-based. If unset, a meter shows every turn and pulses every 8 turns.",
  },
  meterStyle: {
    label: "Meter style",
    help: "The format of Freehand's resource lines: the meter line and the first line of every pulse (automatic, adaptive or on request). Both show the same numbers.",
    choices: {
      inherit: inherit("Percent"),
      freehand: {
        name: "Freehand",
        description: "FreeHand's status line",
        detail:
          "[harness] turn 12 | context 84,000 / 1,000,000 tokens | total in 1,000,000 (cached 710,000) out 44,120 | $0.84 | 6.2 min elapsed. Turns count up from 1 across the session; context is the last request's input. Pulses start with the same line.",
      },
      percent: {
        name: "Percent",
        description: "Compact line with context percent",
        detail:
          "[meter] turn 12 | ctx 84k/1M (8.4%) | tok … cached …% | $0.84 | elapsed. Pulses keep their compact [FH pulse] ctx~… line.",
      },
    },
  },
  cues: {
    label: "Policy cues",
    help: "Whether Freehand adds its own guidance. Tools and data stay available either way. These cues are separate from Context reminders: when a cue or pulse already covers a request, the same batch is not sent a second context reminder.",
    choices: {
      inherit: inherit("On"),
      on: {
        name: "On",
        description: "Add Freehand guidance",
        detail:
          "Appends a short paragraph to the system prompt each request: the freehand_context actions, or with Context access Transcript file, how the transcript file can be edited. Pulses include suggestions (which results look reclaimable).",
      },
      off: {
        name: "Off",
        description: "Data only",
        detail:
          "No guidance paragraph; automatic pulses become plain meter lines with numbers only, and adaptive pulses still report numbers when triggered.",
      },
    },
  },
} as const;
