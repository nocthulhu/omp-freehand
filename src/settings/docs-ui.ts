// UI pressure, status indicator, startup, and prompt cache docs.
export const uiDocs = {
  pressureThreshold: {
    label: "Pressure threshold",
    help: "Context percent at which Adaptive telemetry adds a pulse and pulses list reclaimable tool results, 0-95 in steps of 5. 0 turns off only this trigger; large-output and cold-cache pulses still happen.",
  },
  statusIndicator: {
    label: "Status bar",
    help: "A compact FH entry in OMP's status bar (interactive sessions only).",
    choices: {
      true: {
        name: "On",
        description: "Show FH status",
        detail:
          "Shows FH: with the active session preset (prompt style when inherited), any effort ceiling, and paused when context edits are paused.",
      },
      false: { name: "Off", description: "Hide FH status", detail: "No status bar entry." },
    },
  },
  quietStartup: {
    label: "Quiet startup",
    help: "The notice Freehand shows when a session starts.",
    choices: {
      true: { name: "On", description: "No startup notice", detail: "No routine notice; warnings still appear." },
      false: {
        name: "Off",
        description: "Show startup notice",
        detail: "Shows Freehand's mode and effort grant at session start.",
      },
    },
  },
  updateCheck: {
    label: "Update check",
    help: "Checks GitHub Releases at most once every 24 hours when an interactive main session starts and notifies you with the matching OMP upgrade command when a newer Freehand version is published. Runs in the background, stays silent when up to date or offline, and never runs in stock sessions or subagents.",
    choices: {
      true: {
        name: "On",
        description: "Notify on new releases",
        detail:
          "Checks GitHub Releases in the background (cached for 24 hours) and shows the exact upgrade command when a newer version is available.",
      },
      false: {
        name: "Off",
        description: "No automatic checks",
        detail: "Never contacts GitHub automatically. Manual /freehand update still works on demand.",
      },
    },
  },
  promptCache: {
    label: "Prompt cache",
    help: "Reuses Freehand's own prompt and skill-list rewriting within a session when the prompt is unchanged. Local CPU work only; it does not affect the provider's prompt cache or what the model sees.",
    choices: {
      true: {
        name: "On",
        description: "Reuse rewrites",
        detail: "Reuses the last rewrite when the prompt and skill registry are identical.",
      },
      false: { name: "Off", description: "Rewrite every request", detail: "Recomputes the rewrite every request." },
    },
  },
} as const;
